import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { resetDbForTests } from "./db";
import { seedSourcesFromExport, writeOrnamentSourcesExport } from "./export";
import { createSource, upsertSourceFromNotion } from "./repository";

test("ornament export is deterministic across writes", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ornament-export-"));
  const databasePath = path.join(tempDir, "test.sqlite");
  const exportPath = path.join(tempDir, "sources.json");

  process.env.ORNAMENT_DB_PATH = databasePath;
  resetDbForTests();

  await createSource({
    title: "Ornament Plate A",
    creator: "Anonymous",
    year: "1899",
    type: "The Met",
    era: "Victorian",
    region: "England",
    url: "https://example.com/a",
    filePath: "https://images.example.com/a.jpg",
    notionPageId: "page-a",
    status: "to_read",
    notes: "Border study",
  });

  await createSource({
    title: "Ornament Plate B",
    creator: "Anonymous",
    year: "1901",
    type: "The Met",
    era: "Victorian",
    region: undefined,
    url: "https://example.com/b",
    filePath: "https://images.example.com/b.jpg",
    notionPageId: "page-b",
    status: "to_read",
    notes: "",
    archivedAt: "2026-07-17T00:00:00.000Z",
  });

  const first = await writeOrnamentSourcesExport(exportPath);
  const firstContents = fs.readFileSync(exportPath, "utf8");
  const second = await writeOrnamentSourcesExport(exportPath);
  const secondContents = fs.readFileSync(exportPath, "utf8");

  assert.equal(first.snapshot.schemaVersion, 1);
  assert.equal(first.snapshot.counts.total, 2);
  assert.equal(first.snapshot.counts.active, 1);
  assert.equal(first.snapshot.counts.archived, 1);
  assert.equal(first.snapshot.sources[0].notionPageId, "page-a");
  assert.equal(first.snapshot.sources[1].notionStatus, "Archived");
  assert.equal(firstContents, secondContents);
  assert.deepEqual(first.snapshot, second.snapshot);

  resetDbForTests();
  delete process.env.ORNAMENT_DB_PATH;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("seeding from the committed snapshot keeps source IDs stable across fresh databases", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ornament-seed-"));
  const exportPath = path.join(tempDir, "sources.json");
  const notionRow = {
    title: "Ornament Plate A",
    creator: "Anonymous",
    year: "1899",
    type: "The Met",
    era: "Victorian",
    region: "England",
    url: "https://example.com/a",
    filePath: "https://images.example.com/a.jpg",
    notionPageId: "page-a",
    status: "to_read" as const,
    notes: "",
  };

  process.env.ORNAMENT_DB_PATH = path.join(tempDir, "first.sqlite");
  resetDbForTests();
  await upsertSourceFromNotion(notionRow);
  await upsertSourceFromNotion({ ...notionRow, title: "Archived Plate", notionPageId: "page-old", archivedAt: "2026-07-17T00:00:00.000Z" });
  const first = await writeOrnamentSourcesExport(exportPath);
  const firstContents = fs.readFileSync(exportPath, "utf8");

  // A second run starts from an empty database, as it does in GitHub Actions.
  process.env.ORNAMENT_DB_PATH = path.join(tempDir, "second.sqlite");
  resetDbForTests();
  const seed = await seedSourcesFromExport(exportPath);
  await upsertSourceFromNotion(notionRow);
  await upsertSourceFromNotion({ ...notionRow, title: "Archived Plate", notionPageId: "page-old", archivedAt: new Date().toISOString() });
  await upsertSourceFromNotion({ ...notionRow, title: "New Plate", notionPageId: "page-new" });
  const second = await writeOrnamentSourcesExport(exportPath);

  assert.equal(seed.restored, 2);
  assert.equal(second.snapshot.counts.total, 3);
  for (const source of first.snapshot.sources) {
    assert.deepEqual(second.snapshot.sources.find((entry) => entry.notionPageId === source.notionPageId), source);
  }

  // Seeding again and changing nothing leaves the file byte-for-byte the same.
  process.env.ORNAMENT_DB_PATH = path.join(tempDir, "third.sqlite");
  resetDbForTests();
  fs.writeFileSync(exportPath, firstContents);
  await seedSourcesFromExport(exportPath);
  await upsertSourceFromNotion(notionRow);
  await writeOrnamentSourcesExport(exportPath);
  assert.equal(fs.readFileSync(exportPath, "utf8"), firstContents);

  resetDbForTests();
  fs.rmSync(tempDir, { recursive: true, force: true });
});
