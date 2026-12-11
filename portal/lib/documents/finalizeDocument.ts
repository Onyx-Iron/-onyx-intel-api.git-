/**
 * Finalize documents.status once every split page has a terminal OCR status
 * (and takeoff is not still mid-flight). Takeoff also finalizes via
 * /api/takeoff/split-status; Documents list/retry must not leave
 * status="split" forever after OCR completes, nor mark complete while
 * takeoff pages are still processing.
 */

import { missingPageNumbers } from "@/lib/documents/processing-display";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyDb = any;

const TERMINAL_DOC = new Set([
  "complete",
  "ready",
  "done",
  "failed",
  "error",
  "complete_with_errors",
]);

const TERMINAL_TAKEOFF = new Set(["done", "error", "skipped"]);

export function splitStillInProgress(doc: { split_status?: string | null; page_count?: number | null; meta: unknown }): boolean {
  if (["pending", "processing"].includes(doc.split_status ?? "")) return true;
  if (["done", "error", "failed"].includes(doc.split_status ?? "")) return false;
  const summary = (doc.meta as { processing_summary?: { pages_split_through?: number; pages_total?: number } } | null)?.processing_summary;
  const through = summary?.pages_split_through;
  const total = summary?.pages_total ?? doc.page_count;
  return typeof through === "number" && Number.isFinite(through) &&
    typeof total === "number" && Number.isFinite(total) && total > 0 && through < total;
}

export async function loadFinalizePages(db: AnyDb, tenantId: string, ids: string[]) {
  const pages: Array<{ id: string; document_id: string; status: string | null; takeoff_status: string | null; page_number?: number | null; takeoff_error?: string | null }> = [];
  // Keyset pagination avoids offset shifts and works with smaller server caps.
  let cursor: string | undefined;
  for (;;) {
    let query = db.from("document_pages")
      .select("id, document_id, status, takeoff_status, page_number, takeoff_error")
      .eq("tenant_id", tenantId).in("document_id", ids)
      .order("id", { ascending: true }).limit(1000);
    if (cursor !== undefined) query = query.gt("id", cursor);
    const { data, error } = await query;
    if (error) return { pages: [], error };
    if (!data?.length) return { pages, error: null };
    const next = data[data.length - 1].id;
    if (!next || next === cursor) return { pages: [], error: { message: "Page cursor did not advance" } };
    pages.push(...data);
    cursor = next;
  }
}

export type FinalizeResult = {
  documentId: string;
  status: string;
  pagesTotal: number;
  pagesOcrOk: number;
  pagesOcrError: number;
};

/**
 * For docs still in split/processing/queued, roll up document_pages OCR
 * terminals into documents.status. Idempotent.
 */
export async function finalizeDocumentsFromOcr(
  db: AnyDb,
  tenantId: string,
  documentIds?: string[],
  projectId?: string | null,
): Promise<FinalizeResult[]> {
  let docsQ = db
    .from("documents")
    .select("id, status, split_status, page_count, meta")
    .eq("tenant_id", tenantId)
    .in("status", ["split", "processing", "queued"]);
  if (projectId) {
    docsQ = docsQ.eq("project_id", projectId);
  }
  if (documentIds?.length) {
    docsQ = docsQ.in("id", documentIds);
  }
  const { data: docs, error: docsErr } = await docsQ;
  if (docsErr) {
    console.error("[finalizeDocumentsFromOcr] list docs", docsErr);
    return [];
  }
  if (!docs?.length) return [];

  const ids = (docs as Array<{ id: string }>).map((d) => d.id);
  const { pages, error: pagesErr } = await loadFinalizePages(db, tenantId, ids);
  if (pagesErr) {
    console.error("[finalizeDocumentsFromOcr] list pages", pagesErr);
    return [];
  }

  const byDoc = new Map<string, {
    total: number;
    done: number;
    errored: number;
    takeoffInFlight: number;
    takeoffError: number;
    pageNumbers: number[];
  }>();
  for (const p of (pages ?? []) as Array<{
    document_id: string;
    status: string | null;
    takeoff_status: string | null;
    page_number?: number | null;
  }>) {
    const cur = byDoc.get(p.document_id) ?? {
      total: 0, done: 0, errored: 0, takeoffInFlight: 0, takeoffError: 0, pageNumbers: [],
    };
    cur.total += 1;
    if (p.status === "done") cur.done += 1;
    else if (p.status === "error") cur.errored += 1;
    if (typeof p.page_number === "number") cur.pageNumbers.push(p.page_number);
    if (p.takeoff_status === "pending" || p.takeoff_status === "processing") {
      cur.takeoffInFlight += 1;
    } else if (p.takeoff_status === "error") {
      cur.takeoffError += 1;
    } else if (p.takeoff_status && !TERMINAL_TAKEOFF.has(p.takeoff_status)) {
      cur.takeoffInFlight += 1;
    }
    byDoc.set(p.document_id, cur);
  }

  const results: FinalizeResult[] = [];
  const now = new Date().toISOString();

  for (const doc of docs as Array<{ id: string; status: string; split_status?: string | null; page_count: number | null; meta: unknown }>) {
    if (TERMINAL_DOC.has(String(doc.status)) || splitStillInProgress(doc)) continue;
    // Explicit split failures belong to the splitter/retry workflow.
    if (["error", "failed"].includes(doc.split_status ?? "")) continue;
    const stats = byDoc.get(doc.id) ?? { total: 0, done: 0, errored: 0, takeoffInFlight: 0, takeoffError: 0, pageNumbers: [] };
    if (stats.total === 0 && !(doc.split_status === "done" && (doc.page_count ?? 0) > 0)) continue;
    const settled = stats.done + stats.errored;
    if (settled !== stats.total) continue;
    // Don't terminalize parent while takeoff workers are still running —
    // otherwise Documents flips to complete and Takeoff split-status skips.
    if (stats.takeoffInFlight > 0) continue;

    const prevMeta = (doc.meta && typeof doc.meta === "object")
      ? doc.meta as Record<string, unknown>
      : {};
    const prevSummary = (typeof prevMeta.processing_summary === "object" && prevMeta.processing_summary)
      ? prevMeta.processing_summary as Record<string, unknown>
      : {};

    // Split may omit pages whose storage upload failed — those never get a
    // document_pages row. Treat missing pages as errors so we don't mark a
    // clean "complete" that hides lost sheets and disables Retry.
    const expectedPages = typeof doc.page_count === "number" && doc.page_count > 0
      ? doc.page_count
      : stats.total;
    const failedUploads = typeof prevSummary.failed_uploads === "number"
      ? prevSummary.failed_uploads
      : 0;
    const numberedMissing = stats.pageNumbers.length === stats.total
      ? missingPageNumbers(expectedPages, stats.pageNumbers)
      : [];
    const uniqueValid = new Set(stats.pageNumbers.filter(n => Number.isInteger(n) && n >= 1 && n <= expectedPages)).size;
    const missingPages = Math.max(0, expectedPages - stats.total,
      stats.pageNumbers.length === stats.total ? expectedPages - uniqueValid : 0,
      failedUploads);
    const effectiveErrors = stats.errored + missingPages + stats.takeoffError;

    const finalStatus = effectiveErrors >= expectedPages && stats.done === 0
      ? "failed"
      : effectiveErrors > 0
        ? "complete_with_errors"
        : "complete";

    const errorParts: string[] = [];
    if (stats.errored > 0) errorParts.push(`${stats.errored} of ${stats.total} page(s) failed OCR`);
    if (stats.takeoffError > 0) errorParts.push(`${stats.takeoffError} page(s) failed takeoff`);
    if (numberedMissing.length > 0) errorParts.push(`Missing pages: ${numberedMissing.join(", ")}`);
    else if (missingPages > 0) errorParts.push(`${missingPages} page(s) missing after split`);

    const ocrStatus = stats.errored === 0 && missingPages === 0
      ? "done"
      : stats.done > 0
        ? "partially_completed"
        : "error";
    const takeoffStatus = stats.takeoffError === 0
      ? "done"
      : stats.takeoffError < stats.total
        ? "partially_completed"
        : "error";

    let update = db.from("documents").update({
      status: finalStatus,
      split_status: "done",
      ocr_status: ocrStatus,
      takeoff_status: takeoffStatus,
      processed_at: now,
      // Keep the expected PDF page count when split recorded it; otherwise
      // fall back to rows that actually exist.
      page_count: expectedPages,
      last_error: errorParts.length ? errorParts.join("; ") : null,
      last_error_step: errorParts.length
        ? (stats.errored > 0 ? "ocr" : stats.takeoffError > 0 ? "takeoff" : "split")
        : null,
      meta: {
        ...prevMeta,
        processing_summary: {
          ...prevSummary,
          pages_total: expectedPages,
          pages_ocr_ok: stats.done,
          pages_ocr_failed: stats.errored,
          pages_takeoff_failed: stats.takeoffError,
          pages_missing: missingPages,
          missing_page_numbers: numberedMissing,
          ocr_finalized_at: now,
        },
      },
    }).eq("id", doc.id).eq("tenant_id", tenantId).eq("status", doc.status);
    update = doc.split_status == null ? update.is("split_status", null) : update.eq("split_status", doc.split_status);
    const { data: updated, error: updErr } = await update.select("id");

    if (updErr) {
      console.error("[finalizeDocumentsFromOcr] update", doc.id, updErr);
      continue;
    }
    if (!updated?.length) continue;
    results.push({
      documentId: doc.id,
      status: finalStatus,
      pagesTotal: stats.total,
      pagesOcrOk: stats.done,
      pagesOcrError: stats.errored,
    });
  }

  return results;
}
