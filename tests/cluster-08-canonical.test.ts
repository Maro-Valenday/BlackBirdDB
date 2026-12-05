import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

import {
  DEDUP_LEVELS,
  DEDUP_SEMANTIC_THRESHOLD,
  DEDUP_SKIP_REASONS,
  canonicalIdFor,
  clusterIdFor,
  clusterRecords,
  dedupReport,
  isDedupLevel,
  persistClusters,
} from "../src/core/dedup.ts";
import { openMigratedStore } from "./support/migrated-store.ts";
import { saveRecord } from "../src/core/records.ts";
import { upsertRecordMeta } from "../src/core/cluster-meta.ts";
import { withFreshDir } from "./support/portable.ts";

/** A §7-shaped record. No clock, no fixture directory, no database. */
function rec(id: string, title: string, body: string, extra: Record<string, unknown> = {}): any {
  return { id, title, body, kind: "fact", project: "BlackBirdDB", status: "ACTIVE", ...extra };
}

/** Every permutation of `items`, so order-independence is measured, not assumed. */
function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i++) {
    const rest = [...items.slice(0, i), ...items.slice(i + 1)];
    for (const tail of permutations(rest)) out.push([items[i]!, ...tail]);
  }
  return out;
}

test("§7 vocabulary: DEDUP_LEVELS is the three tiers, frozen and closed, in strength order", () => {
  assert.deepEqual([...DEDUP_LEVELS], ["exact", "lexical", "semantic"]);
  assert.ok(Object.isFrozen(DEDUP_LEVELS));
  for (const level of DEDUP_LEVELS) assert.ok(isDedupLevel(level));
  assert.equal(isDedupLevel("fuzzy"), false);
  assert.equal(isDedupLevel(""), false);
  assert.equal(isDedupLevel(undefined), false);
});

test("NEGATIVE CONTROL: isDedupLevel can fail, so a green membership test means something", () => {
  // The oracle would be "exact" if the table were empty or wrongly ordered.
  assert.deepEqual(
    DEDUP_LEVELS.filter((level) => isDedupLevel(level)),
    [...DEDUP_LEVELS],
  );
  assert.equal(isDedupLevel("EXACT"), false, "membership is case-sensitive, not a lowercasing accident");
  assert.equal(DEDUP_LEVELS.length, 3);
});

test("§7 tier 1 (exact): case, whitespace and punctuation differences do not create a second cluster", () => {
  const clusters = clusterRecords([
    rec("a", "Port is 8080", "the service listens on 8080"),
    rec("b", "port is 8080", "THE SERVICE listens on 8080!"),
  ]);
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0]!.size, 2);
  assert.deepEqual(clusters[0]!.members, ["a", "b"]);
  assert.equal(clusters[0]!.level, "exact", "the tier that produced the merge is reported");
});

test("§7 tier 2 (lexical): a reworded title with a shared body clusters at the lexical tier", () => {
  const clusters = clusterRecords([
    rec("c", "Cache TTL is 30 seconds", "cache entries expire after 30 seconds"),
    rec("d", "Cache TTL is thirty seconds", "cache entries expire after 30 seconds in production"),
  ]);
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0]!.level, "lexical");
});

test("§7 tier 3 (semantic) runs ONLY with a backend, and then reports itself as run", () => {
  const records = [
    rec("e", "Login needs MFA", "the login flow requires a second factor"),
    rec("f", "MFA for sign-in", "authentication demands an extra factor"),
  ];
  const without = dedupReport(records);
  assert.deepEqual(without.levels, ["exact", "lexical"]);
  assert.equal(without.clusters.length, 0);
  assert.deepEqual(
    without.skipped.map((skip) => [skip.level, skip.reason]),
    [["semantic", "no_backend"]],
  );
  for (const skip of without.skipped) {
    assert.ok((DEDUP_SKIP_REASONS as readonly string[]).includes(skip.reason));
  }
  const supplied = dedupReport(records, { semantic: () => 0.95 });
  assert.deepEqual(supplied.levels, ["exact", "lexical", "semantic"]);
  assert.deepEqual(supplied.skipped, []);
  assert.equal(supplied.clusters.length, 1);
  assert.equal(supplied.clusters[0]!.level, "semantic");
});

test("§7 semantic threshold is honoured: below the threshold does NOT merge, at it does", () => {
  const records = [
    rec("g", "Login needs MFA", "the login flow requires a second factor"),
    rec("h", "MFA for sign-in", "authentication demands an extra factor"),
  ];
  const justUnder = dedupReport(records, { semantic: () => DEDUP_SEMANTIC_THRESHOLD - 0.001 });
  assert.equal(justUnder.clusters.length, 0, "below the threshold must not merge");
  assert.deepEqual(justUnder.skipped, [], "a low score is a real answer, not a skip");
  const atThreshold = dedupReport(records, { semantic: () => DEDUP_SEMANTIC_THRESHOLD });
  assert.equal(atThreshold.clusters.length, 1, "the threshold is inclusive");
});

test("§23 DEGRADATION: a throwing backend degrades to the cheap tiers and REPORTS it", () => {
  const records = [
    rec("i", "Port is 8080", "the service listens on 8080"),
    rec("j", "port is 8080", "the service listens on 8080"),
    rec("k", "Login needs MFA", "the login flow requires a second factor"),
    rec("l", "MFA for sign-in", "authentication demands an extra factor"),
  ];
  const report = dedupReport(records, {
    semantic: () => {
      throw new Error("embedding backend unreachable");
    },
  });
  assert.deepEqual(report.levels, ["exact", "lexical"], "the tiers that DID run are still reported");
  assert.deepEqual(
    report.skipped.map((skip) => [skip.level, skip.reason]),
    [["semantic", "backend_threw"]],
  );
  assert.equal(report.skipped[0]!.detail.includes("embedding backend unreachable"), true);
  assert.equal(report.clusters.length, 1, "the exact-tier duplicate is kept");
  assert.deepEqual(report.clusters[0]!.members, ["i", "j"]);
});

test("the three backend states are distinguishable: absent, throwing, working", () => {
  const records = [rec("m", "A", "aaa"), rec("n", "B", "bbb")];
  const absent = dedupReport(records);
  const threw = dedupReport(records, {
    semantic: () => {
      throw new Error("boom");
    },
  });
  const worked = dedupReport(records, { semantic: () => 0 });
  assert.equal(absent.skipped[0]!.reason, "no_backend");
  assert.equal(threw.skipped[0]!.reason, "backend_threw");
  assert.deepEqual(worked.skipped, []);
  assert.notEqual(absent.skipped[0]!.reason, threw.skipped[0]!.reason);
});

test("a non-finite backend score is REPORTED as invalid, never used as a merge", () => {
  // `Number.NaN` is a VALUE, not a function: writing `Number.NaN()` would throw
  // a TypeError and exercise the `backend_threw` path instead of this one.
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, "0.95", null]) {
    const report = dedupReport([rec("o", "A", "aaa"), rec("p", "B", "bbb")], {
      semantic: () => bad as any,
    });
    assert.deepEqual(
      report.skipped.map((skip) => skip.reason),
      ["backend_invalid_score"],
      "a non-number score is reported, not coerced",
    );
    assert.equal(report.clusters.length, 0, "a non-number must not satisfy >= threshold");
  }
});

test("§7 content-derived ids: canonicalIdFor and cluster_id are stable under EVERY input order", () => {
  const records = [
    rec("q", "Rate limit 100 rpm", "requests per minute"),
    rec("r", "Rate limit is 100 rpm", "REQUESTS PER MINUTE"),
    rec("s", "RATE LIMIT 100 RPM", "requests per minute."),
  ];
  const seen = new Set<string>();
  for (const permutation of permutations(records)) {
    seen.add(JSON.stringify(dedupReport(permutation).clusters));
    assert.equal(canonicalIdFor(permutation), canonicalIdFor([...permutation].reverse()));
  }
  assert.equal(seen.size, 1, "every permutation produced the same clusters");
  const forward = dedupReport(records);
  assert.equal(forward.clusters.length, 1);
  assert.equal(forward.clusters[0]!.size, 3);
});

test("canonicalIdFor is CONTENT-derived: a later run with more members agrees", () => {
  const first = [rec("t", "TTL is 30s", "cache entries expire after 30 seconds")];
  const second = [first[0]!, rec("u", "TTL is thirty seconds", "cache entries expire after 30 seconds")];
  assert.equal(canonicalIdFor(first), canonicalIdFor(second), "adding a member must not renumber");
  assert.equal(canonicalIdFor(first), "t");
});

test("scope and kind are inside the key: one sentence in two projects is two clusters", () => {
  const members = [
    rec("v", "Port is 8080", "the service listens on 8080"),
    rec("w", "port is 8080", "the service listens on 8080"),
  ];
  assert.notEqual(clusterIdFor(members, "Alpha", "fact"), clusterIdFor(members, "Beta", "fact"));
  assert.notEqual(clusterIdFor(members, "Alpha", "fact"), clusterIdFor(members, "Alpha", "decision"));
  assert.match(clusterIdFor(members, "Alpha", "fact"), /^cl1:[0-9a-f]{32}$/);
});

test("a cluster id cannot be mistaken for a record id: the cl1: prefix, and size agrees with members", () => {
  const cluster = clusterRecords([
    rec("x", "Port is 8080", "the service listens on 8080"),
    rec("y", "port is 8080", "the service listens on 8080"),
  ])[0]!;
  assert.equal(cluster.cluster_id.startsWith("cl1:"), true);
  assert.notEqual(cluster.cluster_id, cluster.canonical_id);
  assert.equal(cluster.members.includes(cluster.canonical_id), true, "the representative is a member");
  assert.equal(cluster.size, cluster.members.length);
});

test("singletons are NOT clusters, so a non-duplicate keeps the 'not yet placed' sentinel", () => {
  const report = dedupReport([rec("z1", "Alone", "nothing to merge"), rec("z2", "Also alone", "nor here")]);
  assert.deepEqual(report.clusters, []);
  assert.equal(report.considered, 2, "both were considered, neither was a duplicate");
  assert.equal(report.clustered, 0);
});

test("the representative is the §6-strongest member, not the first or the lowest id", () => {
  // "aaa-model" sorts BEFORE "zzz-user", so if the representative were chosen by
  // id order it would be the model claim. §6 puts a user claim at rung 1 and a
  // model inference at rung 5, so the user claim must win in BOTH input orders.
  const model = { source_type: "model", verified: false };
  const user = { source_type: "user", verified: true };
  const forward = clusterRecords([
    rec("zzz-user", "Same text", "identical body text", user),
    rec("aaa-model", "Same text", "identical body text", model),
  ]);
  assert.equal(forward.length, 1, "identical text, so the content tiers cannot choose");
  assert.equal(forward[0]!.canonical_id, "zzz-user");
  const reversed = clusterRecords([
    rec("aaa-model", "Same text", "identical body text", model),
    rec("zzz-user", "Same text", "identical body text", user),
  ]);
  assert.equal(reversed[0]!.canonical_id, "zzz-user", "input order must not move the representative");
});

test("malformed input costs one row, not the run", () => {
  const report = dedupReport([null, 42, {}, rec("ok1", "Port is 8080", "the service listens on 8080"), rec("ok2", "port is 8080", "the service listens on 8080")]);
  assert.equal(report.considered, 2);
  assert.deepEqual(report.clusters[0]!.members, ["ok1", "ok2"]);
  assert.deepEqual(clusterRecords(null), []);
});

test("different kinds or projects never cluster, however similar the text", () => {
  const clusters = clusterRecords([
    rec("p1", "Port is 8080", "the service listens on 8080", { project: "Alpha" }),
    rec("p2", "port is 8080", "the service listens on 8080", { project: "Beta" }),
    rec("p3", "Port is 8080", "the service listens on 8080", { kind: "decision", project: "Alpha" }),
  ]);
  assert.deepEqual(clusters, []);
});

test("clusterRecords and dedupReport cannot disagree: same input, same clusters", () => {
  const records = [
    rec("m1", "Port is 8080", "the service listens on 8080"),
    rec("m2", "port is 8080", "the service listens on 8080"),
    rec("m3", "Cache TTL is 30 seconds", "cache entries expire after 30 seconds"),
    rec("m4", "Cache TTL is thirty seconds", "cache entries expire after 30 seconds in production"),
  ];
  for (const permutation of permutations(records)) {
    assert.deepEqual(clusterRecords(permutation), dedupReport(permutation).clusters);
  }
  const report = dedupReport(records);
  assert.equal(report.clustered, 4, "clustered counts every member, not every cluster");
});

test("the caller's array is never mutated", () => {
  const records = [rec("n1", "Port is 8080", "the service listens on 8080"), rec("n2", "port is 8080", "the service listens on 8080")];
  const before = JSON.stringify(records);
  clusterRecords(records);
  dedupReport(records, { semantic: () => 1 });
  canonicalIdFor(records);
  assert.equal(JSON.stringify(records), before);
});

test("the semantic tier cannot be reached by accident: a non-function backend is reported, not called", () => {
  for (const bogus of [null, undefined, 0, "yes", {}, []]) {
    const report = dedupReport([rec("r1", "A", "aaa"), rec("r2", "B", "bbb")], { semantic: bogus as any });
    assert.deepEqual(report.skipped.map((skip) => skip.reason), ["no_backend"]);
    assert.deepEqual(report.levels, ["exact", "lexical"]);
  }
});

test("persistClusters writes one row per member, all pointing at the representative", () => {
  const report = dedupReport([rec("q1", "Port is 8080", "the service listens on 8080"), rec("q2", "port is 8080", "the service listens on 8080")]);
  const rows: any[] = [];
  const written = persistClusters(report, (row) => rows.push(row));
  assert.equal(written, 2);
  assert.equal(rows.length, report.clustered);
  const cluster = report.clusters[0]!;
  for (const row of rows) {
    assert.equal(row.cluster_id, cluster.cluster_id);
    assert.equal(row.canonical_id, cluster.canonical_id);
    assert.equal(cluster.members.includes(row.record_id), true);
  }
  assert.equal(persistClusters(report, null), 0, "no writer is not a crash");
});

/** A store on a portable scratch dir, ALWAYS CLOSED before the dir is removed. */
async function withStore(label: string, body: (db: DatabaseSync) => Promise<void> | void): Promise<void> {
  await withFreshDir(label, async (dir: string) => {
    const store = openMigratedStore({ path: join(dir, "blackbird.db") });
    try {
      await body(store.db);
    } finally {
      // Without this, Windows holds the file open and rmSync throws EPERM, which
      // would mask whatever the body actually proved.
      store.close();
    }
  });
}

test("§7 PERSISTENCE against a real store: record_meta gains membership, records is untouched", async () => {
  await withStore("cluster-08", async (db: DatabaseSync) => {
    for (const [title, body] of [
      ["Port is 8080", "the service listens on 8080"],
      ["port is 8080", "the service listens on 8080"],
      ["Cache TTL is 30 seconds", "cache entries expire after 30 seconds"],
      ["Cache TTL is thirty seconds", "cache entries expire after 30 seconds in production"],
    ] as const) {
      saveRecord(db, { title, body, kind: "fact", project: "BlackBirdDB" });
    }
    const fingerprint = (): string => JSON.stringify(db.prepare("SELECT * FROM records ORDER BY id").all());
    const before = fingerprint();
    const report = dedupReport(db.prepare("SELECT id, title, body, kind, project, status FROM records ORDER BY id").all());
    assert.equal(report.clusters.length, 2, "two duplicate pairs in the fixture");
    const written = persistClusters(report, (row) => {
      upsertRecordMeta(db, row.record_id, { canonical_id: row.canonical_id, cluster_id: row.cluster_id });
    });
    assert.equal(written, 4);
    assert.equal(fingerprint(), before, "the records table is byte-for-byte unchanged");
    const metas = db.prepare("SELECT record_id, canonical_id, cluster_id FROM record_meta ORDER BY record_id").all();
    assert.equal(metas.length, 4);
    for (const cluster of report.clusters) {
      for (const member of cluster.members) {
        const row = metas.find((meta: any) => meta.record_id === member);
        assert.ok(row, "member " + member + " has a record_meta row");
        assert.equal(row.canonical_id, cluster.canonical_id);
        assert.equal(row.cluster_id, cluster.cluster_id);
        // The REPRESENTATIVE legitimately has canonical_id === record_id, so it is
        // `cluster_id` that marks a record as clustered: a `cl1:` value, never the
        // record's own id.
        assert.notEqual(row.cluster_id, row.record_id, "a clustered record is distinguishable from an unplaced one");
        assert.equal(row.cluster_id.startsWith("cl1:"), true);
      }
    }
    // The four ORIGINAL rows, compared as a set: `saveRecord` above added a fifth, so
    // comparing the whole table to a pre-insert snapshot would be comparing
    // different populations rather than testing for mutation.
    const untouched = saveRecord(db, { title: "Unrelated", body: "not a duplicate of anything", kind: "fact", project: "BlackBirdDB" }).record.id;
    upsertRecordMeta(db, untouched, {});
    const sentinel = db.prepare("SELECT canonical_id, cluster_id FROM record_meta WHERE record_id = ?").get(untouched) as any;
    assert.equal(sentinel.canonical_id, untouched, "an unclustered record keeps the self-referential sentinel");
    assert.equal(sentinel.cluster_id, untouched);
    const originalIds = JSON.parse(before) as any[];
    const nowRows = db.prepare("SELECT * FROM records ORDER BY id").all() as any[];
    // Compared through JSON, not deepEqual: `node:sqlite` returns NULL-PROTOTYPE
    // rows and `JSON.parse` returns ordinary objects, so a deepEqual on the row
    // objects would fail on the prototype while the content is identical.
    assert.equal(
      JSON.stringify(nowRows.filter((row) => originalIds.some((old) => old.id === row.id))),
      before,
      "not one of the original records was touched by the clustering write",
    );
    assert.equal(nowRows.length, originalIds.length + 1, "only the deliberately added record is new");
  });
});

test("§7 IDEMPOTENCE against a real store: a second run derives the same ids and changes no row", async () => {
  await withStore("cluster-08-idem", async (db: DatabaseSync) => {
    for (const [title, body] of [
      ["Port is 8080", "the service listens on 8080"],
      ["port is 8080", "the service listens on 8080"],
    ] as const) {
      saveRecord(db, { title, body, kind: "fact", project: "BlackBirdDB" });
    }
    const read = () => dedupReport(db.prepare("SELECT id, title, body, kind, project, status FROM records ORDER BY id").all());
    const persist = (report: any) => persistClusters(report, (row) => {
      upsertRecordMeta(db, row.record_id, { canonical_id: row.canonical_id, cluster_id: row.cluster_id });
    });
    const first = read();
    assert.equal(persist(first), 2);
    const afterFirst = JSON.stringify(db.prepare("SELECT * FROM record_meta ORDER BY record_id").all());
    const second = read();
    assert.deepEqual(second.clusters.map((c) => [c.cluster_id, c.canonical_id]), first.clusters.map((c) => [c.cluster_id, c.canonical_id]));
    assert.equal(persist(second), 2);
    assert.equal(JSON.stringify(db.prepare("SELECT * FROM record_meta ORDER BY record_id").all()), afterFirst, "re-persisting identical ids changed no row");
  });
});