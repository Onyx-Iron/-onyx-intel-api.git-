import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { finalizeDocumentsFromOcr } from "./finalizeDocument.ts";

type FakePage = {
  id?: string;
  page_number?: number;
  document_id: string;
  status: string | null;
  takeoff_status?: string | null;
};
type FakeDoc = {
  split_status?: string | null;
  id: string;
  status: string;
  page_count?: number | null;
  meta: Record<string, unknown> | null;
};

function makeDb(args: {
  docs: FakeDoc[];
  failAfter?: string;
  cap?: number;
  pages: FakePage[];
  updates: Array<{ id: string; patch: Record<string, unknown> }>;
}) {
  return {
    from(table: string) {
      if (table === "documents") {
        return {
          select() {
            return {
              eq() {
                return {
                  in(_col: string, statuses: string[]) {
                    const filtered = args.docs.filter((d) => statuses.includes(d.status));
                    return Promise.resolve({ data: filtered, error: null });
                  },
                };
              },
            };
          },
          update(patch: Record<string, unknown>) {
            return {
              eq(col: string, val: string) {
                if (col === "id") {
                  return {
                    eq() {
                      const q = {
                        eq() { return q; },
                        is() { return q; },
                        select() {
                          args.updates.push({ id: val, patch });
                          Object.assign(args.docs.find(d => d.id === val)!, patch);
                          return Promise.resolve({ data: [{ id: val }], error: null });
                        },
                      };
                      return q;
                    },
                  };
                }
                return this;
              },
            };
          },
        };
      }
      if (table === "document_pages") {
        return {
          select() {
            return {
              eq() {
                return {
                  in(_col: string, ids: string[]) {
                    const rows = args.pages.map((p, i) => ({ ...p, id: p.id ?? String(i).padStart(8, "0") }))
                      .filter(p => ids.includes(p.document_id)).sort((a,b) => a.id.localeCompare(b.id));
                    let cursor = "";
                    let limit = 1000;
                    const q = {
                      order() { return q; },
                      limit(n: number) { limit = n; return q; },
                      gt(_col: string, value: string) { cursor = value; return q; },
                      then(resolve: (v: unknown) => unknown) {
                        return Promise.resolve(cursor && cursor === args.failAfter
                          ? { data: null, error: { message: "read failed" } }
                          : { data: rows.filter(p => p.id > cursor).slice(0, Math.min(limit, args.cap ?? 1000)), error: null }).then(resolve);
                      },
                    };
                    return q;
                  },
                };
              },
            };
          },
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
  };
}

describe("finalizeDocumentsFromOcr", () => {
  it("finalizes split docs when every page OCR is terminal", async () => {
    const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
    const db = makeDb({
      docs: [{ id: "d1", status: "split", page_count: 2, meta: {} }],
      pages: [
        { document_id: "d1", status: "done" },
        { document_id: "d1", status: "done" },
      ],
      updates,
    });

    const results = await finalizeDocumentsFromOcr(db, "tenant-1");
    assert.equal(results.length, 1);
    assert.equal(results[0].status, "complete");
    assert.equal(updates[0]?.patch.status, "complete");
    assert.equal(updates[0]?.patch.split_status, "done");
  });

  it("marks complete_with_errors when some OCR pages failed", async () => {
    const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
    const db = makeDb({
      docs: [{ id: "d2", status: "split", page_count: 2, meta: null }],
      pages: [
        { document_id: "d2", status: "done" },
        { document_id: "d2", status: "error" },
      ],
      updates,
    });

    const results = await finalizeDocumentsFromOcr(db, "tenant-1");
    assert.equal(results[0]?.status, "complete_with_errors");
  });

  it("marks complete_with_errors when split omitted pages", async () => {
    const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
    const db = makeDb({
      docs: [{
        id: "d4",
        status: "split",
        page_count: 10,
        meta: { processing_summary: { failed_uploads: 2 } },
      }],
      pages: Array.from({ length: 8 }, () => ({
        document_id: "d4",
        status: "done",
      })),
      updates,
    });

    const results = await finalizeDocumentsFromOcr(db, "tenant-1");
    assert.equal(results[0]?.status, "complete_with_errors");
    assert.match(String(updates[0]?.patch.last_error), /missing/i);
  });

  it("does not finalize while pages are still pending", async () => {
    const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
    const db = makeDb({
      docs: [{ id: "d3", status: "split", meta: {} }],
      pages: [
        { document_id: "d3", status: "done" },
        { document_id: "d3", status: "pending" },
      ],
      updates,
    });

    const results = await finalizeDocumentsFromOcr(db, "tenant-1");
    assert.equal(results.length, 0);
    assert.equal(updates.length, 0);
  });

  it("does not finalize while takeoff is still in flight", async () => {
    const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
    const db = makeDb({
      docs: [{ id: "d5", status: "split", page_count: 1, meta: {} }],
      pages: [
        { document_id: "d5", status: "done", takeoff_status: "processing" },
      ],
      updates,
    });

    const results = await finalizeDocumentsFromOcr(db, "tenant-1");
    assert.equal(results.length, 0);
    assert.equal(updates.length, 0);
  });
});

describe("finalization integrity", () => {
  function fixture(n: number, expected = n) {
    const doc: FakeDoc = { id: "plan", status: "processing", split_status: "done", page_count: expected, meta: {} };
    const pages: FakePage[] = Array.from({ length: n }, (_, i) => ({
      document_id: doc.id, page_number: i + 1, status: "done", takeoff_status: "done",
    }));
    const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
    return { doc, pages, updates, docs: [doc], cap: 1000, failAfter: undefined as string | undefined };
  }
  for (const n of [999, 1000, 1001, 2501]) {
    it("reads every page: " + n, async () => {
      const f = fixture(n);
      const result = await finalizeDocumentsFromOcr(makeDb(f), "tenant-1");
      assert.equal(result[0]?.pagesTotal, n);
      assert.equal(result[0]?.status, "complete");
    });
  }
  it("handles a smaller server cap", async () => {
    const f = fixture(1501); f.cap = 200;
    assert.equal((await finalizeDocumentsFromOcr(makeDb(f), "tenant-1"))[0]?.pagesTotal, 1501);
  });
  for (const stage of ["OCR", "takeoff"]) {
    it("waits for late pending " + stage, async () => {
      const f = fixture(1001);
      if (stage === "OCR") f.pages[1000].status = "pending";
      else f.pages[1000].takeoff_status = "processing";
      assert.deepEqual(await finalizeDocumentsFromOcr(makeDb(f), "tenant-1"), []);
      assert.equal(f.updates.length, 0);
    });
  }
  it("waits across three split batches and finalizes once", async () => {
    const f = fixture(50, 150); f.doc.split_status = "processing";
    for (let batch = 1; batch <= 2; batch++) {
      assert.deepEqual(await finalizeDocumentsFromOcr(makeDb(f), "tenant-1"), []);
      f.pages.push(...Array.from({length: 50}, (_, i) => ({document_id: "plan", page_number: batch * 50 + i + 1, status: "done", takeoff_status: "done"})));
    }
    f.doc.split_status = "done";
    assert.equal((await finalizeDocumentsFromOcr(makeDb(f), "tenant-1"))[0]?.status, "complete");
    assert.deepEqual(await finalizeDocumentsFromOcr(makeDb(f), "tenant-1"), []);
    assert.equal(f.updates.length, 1);
  });
  it("discards partial database reads and recovers on next poll", async () => {
    const f = fixture(1500); f.failAfter = "00000999";
    assert.deepEqual(await finalizeDocumentsFromOcr(makeDb(f), "tenant-1"), []);
    assert.equal(f.updates.length, 0);
    f.failAfter = undefined;
    assert.equal((await finalizeDocumentsFromOcr(makeDb(f), "tenant-1"))[0]?.status, "complete");
  });
  it("detects missing sheet masked by duplicate", async () => {
    const f = fixture(6); f.pages[3].page_number = 3;
    assert.equal((await finalizeDocumentsFromOcr(makeDb(f), "tenant-1"))[0]?.status, "complete_with_errors");
    assert.match(String(f.updates[0].patch.last_error), /Missing pages: 4/);
  });
  it("fails a finished split with zero uploaded sheets", async () => {
    const f = fixture(0, 5);
    assert.equal((await finalizeDocumentsFromOcr(makeDb(f), "tenant-1"))[0]?.status, "failed");
  });
  it("handles takeoff failure and successful reopened retry", async () => {
    const f = fixture(2); f.pages[1].takeoff_status = "error";
    assert.equal((await finalizeDocumentsFromOcr(makeDb(f), "tenant-1"))[0]?.status, "complete_with_errors");
    f.doc.status = "processing"; f.pages[1].takeoff_status = "done";
    assert.equal((await finalizeDocumentsFromOcr(makeDb(f), "tenant-1"))[0]?.status, "complete");
    assert.equal(f.updates[1].patch.last_error, null);
  });
  it("does not overwrite explicit split failure", async () => {
    const f = fixture(2, 4); f.doc.split_status = "error";
    assert.deepEqual(await finalizeDocumentsFromOcr(makeDb(f), "tenant-1"), []);
  });
  it("ignores stale progress after explicit split completion", async () => {
    const f = fixture(2); f.doc.meta = { processing_summary: { pages_split_through: 1, pages_total: 2 } };
    assert.equal((await finalizeDocumentsFromOcr(makeDb(f), "tenant-1"))[0]?.status, "complete");
  });
});
