// citizen-facing status buckets, inferred from congress.gov "latest action" text
// (the list API has no separate status field).

export const STATUS_LABELS = {
  committee: 'In committee',
  moving: 'Moving forward',
  law: 'Became law',
  failed: 'Failed / vetoed',
  other: 'Other',
};

export const STATUS_FILTERS = new Set(['committee', 'moving', 'law', 'failed']);

// postgres regexes used when filtering. keep in sync with classifyBillStatus below.
export const STATUS_SQL = {
  law: 'became (public|private) law',
  failed: 'vetoed|failed of passage|failed by|not agreed to|rejected by the|motion to reconsider.*failed',
  moving: 'presented to the president|signed by the president|passed/agreed to in (house|senate)|passed (house|senate)|received in the (house|senate)|held at the desk|cloture|motion to proceed',
  committee: 'referred to|subcommittee|ordered to be reported|reported (with|without|amended)|discharged from|introduced',
};

// order matters: check law/failed before broader "passed" / "committee" phrases.
export function classifyBillStatus(latestActionText = '') {
  const t = String(latestActionText || '');
  if (/became (public|private) law/i.test(t)) return 'law';
  if (/vetoed|failed of passage|failed by|not agreed to|rejected by the|motion to reconsider.*failed/i.test(t)) return 'failed';
  if (/presented to the president|signed by the president/i.test(t)) return 'moving';
  if (/passed\/agreed to in (house|senate)|passed (house|senate)/i.test(t)) return 'moving';
  if (/received in the (house|senate)|held at the desk|cloture|motion to proceed/i.test(t)) return 'moving';
  if (/referred to|subcommittee|ordered to be reported|reported (with|without|amended)|discharged from|introduced/i.test(t)) {
    return 'committee';
  }
  return 'other';
}
