// Shared by the settings renderer and translation backend.
const modelSelection = (() => {
  function tier(model) {
    return `${model.slug} ${model.displayName || ""}`.match(/\b(luna|terra|sol|astra)\b/i)?.[1].toLowerCase();
  }
  function version(model) {
    return (`${model.slug} ${model.displayName || ""}`.match(/\d+(?:\.\d+)*/)?.[0] || "0").split(".").map(Number);
  }
  function defaultModel(models) {
    let newest;
    for (const model of models) {
      if (tier(model) !== "terra") continue;
      const a = version(model), b = newest ? version(newest) : [];
      const diff = Array.from({ length: Math.max(a.length, b.length) }, (_, i) => (a[i] || 0) - (b[i] || 0)).find(n => n !== 0) || 0;
      if (!newest || diff > 0) newest = model;
    }
    return (newest || models[0])?.slug || "";
  }
  function resolveModel(models, savedModel, explicitChoice) {
    return explicitChoice && models.some(m => m.slug === savedModel) ? savedModel : defaultModel(models);
  }
  function modelLabel(model, defaultSlug) {
    const label = { luna: "소형/빠름", terra: "중급", sol: "대형", astra: "최상급" }[tier(model)];
    return (model.displayName || model.slug) + (label ? ` · ${label}` : "") + (model.slug === defaultSlug ? "(기본)" : "");
  }
  return { defaultModel, resolveModel, modelLabel };
})();
if (typeof module !== "undefined") module.exports = modelSelection;
