/**
 * Normalized landed-cost categories.
 *
 * NeonPanel stores each landed-cost line with a free-text `amount_type` that comes from the
 * service name on the bill ("Freight Cost by Volume (Landed Cost)", "V  Shipping Freight (Landed Cost)",
 * "FBA Inbound and 3PL", ...). The same kind of cost appears under several names, so every consumer
 * would otherwise map them by hand. This module is the single mapping used by both the Athena tools
 * (as a SQL CASE expression) and the REST tools (as a TS function), so they always agree.
 *
 * Rules are tried in order; the first match wins. Patterns are plain alternations that behave the
 * same in JavaScript and in Athena/Trino regexp_like, and run against the normalized name
 * (lower case, whitespace collapsed).
 */

export const LANDED_COST_CATEGORIES = [
  'purchase_price',
  'assembled_cost',
  'customs_duty',
  'inspection',
  'freight',
  'fba_inbound_3pl',
  'packing_labeling',
  'other',
] as const;

export type LandedCostCategory = (typeof LANDED_COST_CATEGORIES)[number];

export const LANDED_COST_CATEGORY_RULES: ReadonlyArray<{ category: Exclude<LandedCostCategory, 'other'>; pattern: string }> = [
  { category: 'purchase_price', pattern: '^purchase price' },
  { category: 'assembled_cost', pattern: '^assembled cost|assembly' },
  { category: 'customs_duty', pattern: 'custom|duty|duties|tariff|import tax|brokerage|clearance' },
  { category: 'inspection', pattern: 'inspect|quality control|qc check|lab test' },
  { category: 'freight', pattern: 'freight|shipping|transport|trucking|drayage|courier|delivery|cargo|carriage' },
  { category: 'fba_inbound_3pl', pattern: 'fba|3pl|inbound|warehous|fulfil|prep|placement|storage|receiving' },
  { category: 'packing_labeling', pattern: 'packag|packing|label|polybag|bundl' },
];

export function normalizeLandedCostType(costType: string | null | undefined): string {
  return String(costType ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function landedCostCategory(costType: string | null | undefined): LandedCostCategory {
  const normalized = normalizeLandedCostType(costType);
  if (!normalized) return 'other';
  for (const rule of LANDED_COST_CATEGORY_RULES) {
    if (new RegExp(rule.pattern).test(normalized)) return rule.category;
  }
  return 'other';
}

/** SQL CASE expression that maps a cost-type column to its category (same rules as landedCostCategory). */
export function landedCostCategorySql(columnExpr: string): string {
  const normalized = `lower(regexp_replace(trim(COALESCE(${columnExpr}, '')), '\\s+', ' '))`;
  const branches = LANDED_COST_CATEGORY_RULES.map(
    (rule) => `    WHEN regexp_like(${normalized}, '${rule.pattern.replace(/'/g, "''")}') THEN '${rule.category}'`,
  );
  return ['CASE', ...branches, "    ELSE 'other'", '  END'].join('\n');
}
