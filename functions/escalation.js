// Shared by the game page and the diagnostics simulator, so both always use the same odds.
const ESCALATION_DEFAULTS = {
  escalationPerRound: 1,      // Points added to "up" fates each round.
  escalationMax: 10,          // Most points an "up" fate can gain. "up2" gets double.
  escalationDownPerRound: 3,  // Points removed from "down" fates each round.
  escalationMinWeight: 4      // "Down" fates never go below this, so they stay possible.
};

function escalationIncrease(game, round) {
  const value = name => Math.max(0, Number(game?.[name] ?? ESCALATION_DEFAULTS[name]) || 0);
  return Math.min(round * value("escalationPerRound"), value("escalationMax"));
}

function escalatedFateWeight(fate, game, round) {
  const weight = Math.max(0, Number(fate.weight) || 0);
  // Weight 0 means that the host switched this fate off. Escalation must never bring it back.
  if (!weight || fate.enabled === false) return 0;
  if (!game?.escalationEnabled) return weight;
  if (fate.escalates === "up") return weight + escalationIncrease(game, round);
  if (fate.escalates === "up2") return weight + 2 * escalationIncrease(game, round);
  if (fate.escalates !== "down") return weight;
  const perRound = Math.max(0, Number(game.escalationDownPerRound ?? ESCALATION_DEFAULTS.escalationDownPerRound) || 0);
  const minimum = Math.max(0, Number(game.escalationMinWeight ?? ESCALATION_DEFAULTS.escalationMinWeight) || 0);
  return Math.max(Math.min(weight, minimum), weight - round * perRound);
}

if (typeof module !== "undefined" && module.exports) module.exports = { ESCALATION_DEFAULTS, escalationIncrease, escalatedFateWeight };
