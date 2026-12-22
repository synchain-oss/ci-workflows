// Labels a bot may never set, whatever its measured accuracy. Both steps check this list.
// When one of them is suggested, step one passes on only "a human is needed".
export const HIGH_IMPACT = Object.freeze(["prio/P0", "flag/release-blocker", "type/security"]);

// Labels the model is never offered and the tool never touches: set by people, or for PRs only.
const HUMAN_ONLY = ["status/in-progress", "status/duplicate", "status/wontfix"];
// Set by fixed rules, so the model is not asked about them.
const RULE_ONLY = ["source/external", "status/needs-triage"];

const key = (name) => String(name).trim().toLowerCase();
const listed = (names) => {
  const keys = new Set(names.map(key));
  return (name) => keys.has(key(name));
};

export const isHighImpact = listed(HIGH_IMPACT);
export const isRuleOnly = listed(RULE_ONLY);
const isHumanOnly = listed(HUMAN_ONLY);
/** Never suggested and never written. */
export const isOffLimits = (name) => isHumanOnly(name) || key(name).startsWith("ci/");

/** Labels that may be written automatically once the caller lists them in `auto_labels`. */
export function mayBeAutomatic(name) {
  if (isHighImpact(name) || isOffLimits(name)) return false;
  return isRuleOnly(name) || listed(["prio/P2", "prio/P3"])(name) ||
    /^(type|area|platform|format|source)\//.test(key(name));
}
