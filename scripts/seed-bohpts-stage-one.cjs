/* eslint-disable @typescript-eslint/no-require-imports */
require("dotenv/config");
const { Client } = require("pg");
const { applyStageOperation } = require("./manage-server-stages.cjs");
const { seed: seedItems } = require("./seed-base-item-catalog.cjs");
const { seedInstances } = require("./seed-instance-catalog.cjs");
const instanceCatalog = require("../prisma/seeds/instances.json");
const source = require("../prisma/seeds/bohpts-stage-1-loot.json");

const idempotencyKey = "bohpts-stage-1-drop-v3";
const equipmentLastCodes = ["LAB_78", "LAB_81", "LAB_83", "FORTRESS_DUNGEON"];
const equipmentCategories = ["Armor", "Weapon", "Jewelry"];
const normalize = (name) => name.normalize("NFC").trim().replace(/\s+/gu, " ").toLowerCase();

async function seed(client) {
  await client.query("SELECT pg_advisory_xact_lock(715064,1)");
  const prior = await client.query(
    'SELECT 1 FROM "ServerStageAuditEvent" WHERE "idempotencyKey"=$1',
    [idempotencyKey],
  );
  if (prior.rowCount) return { replayed: true, recommendations: 0 };

  const stage = (
    await client.query('SELECT * FROM "ServerStage" WHERE code=$1', [source.stage.code])
  ).rows[0];
  const imports = await client.query(
    'SELECT "idempotencyKey" FROM "ServerStageAuditEvent" WHERE "stageId"=$1 AND "idempotencyKey"=ANY($2)',
    [stage?.id ?? null, ["bohpts-stage-1-drop-v1", "bohpts-stage-1-drop-v2"]],
  );
  const importedKeys = new Set(imports.rows.map((row) => row.idempotencyKey));
  const { labyrinth, labyrinth81, fortress, zaken } = source.sources;
  const lists = [zaken];
  if (!importedKeys.has("bohpts-stage-1-drop-v2")) {
    lists.push(labyrinth81, fortress);
    if (!importedKeys.has("bohpts-stage-1-drop-v1")) lists.push(labyrinth);
  }
  const targetCodes = new Set(lists.map((list) => list.instanceCode));
  await seedInstances(
    client,
    instanceCatalog.filter(([code]) => targetCodes.has(code)),
    { activate: true },
  );
  await seedItems(
    client,
    lists.flatMap((list) =>
      list.items.map(({ name, category }) => ({ canonicalName: name, category })),
    ),
  );

  const replacements = [];
  for (const list of lists) {
    for (const [sortOrder, item] of list.items.entries()) {
      const row = (
        await client.query(
          'SELECT id FROM "Item" WHERE "normalizedName"=$1 AND "partyId" IS NULL AND "isActive"',
          [normalize(item.name)],
        )
      ).rows[0];
      if (!row) throw new Error(`Missing shared item ${item.name}; seed the item catalog first`);
      replacements.push({
        instanceCode: list.instanceCode,
        itemId: row.id,
        sortOrder,
        category: item.category,
        sourceMetadata: {
          source: list.sourceLabel,
          ...(list.tableNote ? { tableNote: list.tableNote } : {}),
          quantity: item.quantity,
          groupChance: item.groupChance,
        },
      });
    }
  }

  const existing = stage
    ? (
        await client.query(
          `SELECT i.code AS "instanceCode", r."itemId", r."sortOrder", r."sourceMetadata", item.category
           FROM "InstanceStageLootRecommendation" r
           JOIN "Instance" i ON i.id=r."instanceId"
           JOIN "Item" item ON item.id=r."itemId"
           WHERE r."stageId"=$1 ORDER BY i.code,r."sortOrder",r.id`,
          [stage.id],
        )
      ).rows
    : [];
  const rows = [
    ...existing.filter((row) => !targetCodes.has(row.instanceCode)),
    ...replacements,
  ];
  const recommendations = rows.filter((row) => !equipmentLastCodes.includes(row.instanceCode));
  for (const instanceCode of equipmentLastCodes) {
    const items = rows.filter((row) => row.instanceCode === instanceCode);
    const isEquipment = (row) => equipmentCategories.includes(row.category);
    const ordered = [...items.filter((row) => !isEquipment(row)), ...items.filter(isEquipment)];
    recommendations.push(...ordered.map((row, sortOrder) => ({ ...row, sortOrder })));
  }
  const input = {
    key: idempotencyKey,
    actor: "catalog-bootstrap",
    sourceLabel: "User-provided BOHPTS Stage 1 tables: Zaken and Lab/Castle Dungeon loot order",
    stage: stage ? { code: stage.code, name: stage.name, sequence: stage.sequence } : source.stage,
    recommendations: recommendations.map(({ instanceCode, itemId, sortOrder, sourceMetadata }) => ({
      instanceCode,
      itemId,
      sortOrder,
      sourceMetadata,
    })),
    ...(stage?.publishedAt ? {} : { publish: true, isSelectable: true }),
    ...(stage ? { expectedRevision: stage.revision } : {}),
  };
  await applyStageOperation(client, input, { manageTransaction: false });
  return { replayed: false, recommendations: replacements.length };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== "--dry-run"))
    throw new Error("Usage: node --experimental-strip-types scripts/seed-bohpts-stage-one.cjs [--dry-run]");
  const dryRun = args[0] === "--dry-run";
  const client = new Client({
    connectionString: process.env.DIRECT_URL ?? process.env.DATABASE_URL,
  });
  try {
    await client.connect();
    await client.query("BEGIN");
    const result = await seed(client);
    await client.query(dryRun ? "ROLLBACK" : "COMMIT");
    process.stdout.write(
      `${dryRun ? "Dry run: " : ""}${result.replayed ? "Stage 1 drop table already applied" : `Stage 1 seed processed ${result.recommendations} user-supplied recommendations`}\n`,
    );
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

module.exports = { seed };
if (require.main === module)
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
