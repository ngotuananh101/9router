"use client";

import { useState, useMemo, useEffect, useRef } from "react";
import PropTypes from "prop-types";
import Modal from "./Modal";
import ProviderIcon from "./ProviderIcon";
import CapacityBadges from "./CapacityBadges";
import { useModelCaps } from "@/shared/hooks/useModelCaps";
import { parseSearchQuery, matchesSearch } from "@/shared/utils/modelSearchFilter";
import { translate } from "@/i18n/runtime";
import { buildModelGroups } from "@/shared/utils/selectableModels";
import { fetchDashboardCatalogInputs } from "@/shared/utils/providerModelCatalog.js";

export default function ModelSelectModal(props) {
  return props.isOpen ? <OpenModelSelectModal {...props} /> : null;
}

function OpenModelSelectModal({
  isOpen,
  onClose,
  onSelect,
  onDeselect,
  onSelectBatch,
  onDeselectBatch,
  selectedModel,
  activeProviders,
  title = "Select Model",
  size = "lg",
  modelAliases = {},
  kindFilter = null,
  capFilter = null,
  addedModelValues = [],
  closeOnSelect = true,
  allowProviderWildcard = false,
}) {
  const { getCaps } = useModelCaps();
  const [searchQuery, setSearchQuery] = useState("");
  const [combos, setCombos] = useState([]);
  const [catalog, setCatalog] = useState(null);
  const [catalogError, setCatalogError] = useState(false);
  const fallbackProviders = useRef(activeProviders);
  useEffect(() => { fallbackProviders.current = activeProviders; }, [activeProviders]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const readJson = async (url) => {
      try {
        const response = await fetch(url, { cache: "no-store", signal });
        return response.ok ? await response.json() : null;
      } catch {
        return null;
      }
    };

    readJson("/api/combos").then((data) => {
      if (!signal.aborted) setCombos(data?.combos || []);
    });
    async function loadCatalog() {
      const [providers, nodes, custom, disabled, aliases] = await Promise.all([
        readJson("/api/providers?include=models"),
        readJson("/api/provider-nodes"),
        readJson("/api/models/custom"),
        readJson("/api/models/disabled"),
        readJson("/api/models/alias"),
      ]);
      if (signal.aborted) return;
      // Don't show potentially disabled targets while model policy is unknown.
      if (!disabled?.disabled || !Array.isArray(nodes?.nodes)) {
        setCatalogError(true);
        return;
      }
      const connections = Array.isArray(providers?.connections) ? providers.connections : fallbackProviders.current;
      const catalogs = await fetchDashboardCatalogInputs(connections, { signal, liveModels: providers?.liveModels });
      if (!signal.aborted) setCatalog({ connections, nodes, custom, disabled, aliases, catalogs });
    }
    loadCatalog().catch(() => {
      if (!signal.aborted) setCatalogError(true);
    });
    return () => controller.abort();
  }, [isOpen]);

  const groupedModels = useMemo(() => {
    if (!catalog) return {};
    return buildModelGroups({
      connections: catalog.connections,
      kindFilter,
      modelAliases: catalog.aliases?.aliases ?? modelAliases,
      providerNodes: catalog.nodes.nodes,
      customModels: catalog.custom?.models,
      disabledModels: catalog.disabled.disabled,
      ...catalog.catalogs,
    });
  }, [catalog, kindFilter, modelAliases]);

  // Parse search query into structured query (regex, positive tokens, negative tokens)
  const parsedQuery = useMemo(() => parseSearchQuery(searchQuery), [searchQuery]);

  // Filter combos by search query (and hide combos when kindFilter is set — combos are LLM-only by design)
  const filteredCombos = useMemo(() => {
    if (kindFilter || capFilter) return [];
    if (parsedQuery.isEmpty) return combos;
    return combos.filter(c => matchesSearch(c.name, parsedQuery));
  }, [combos, parsedQuery, kindFilter, capFilter]);

  // Filter models by search query (supports substring, regex, and negation !token / -token)
  const filteredGroups = useMemo(() => {
    const addedValues = new Set(addedModelValues);
    const filtered = {};
    Object.entries(groupedModels).forEach(([providerId, group]) => {
      let models = group.models;
      // Filter by input-modality capability (vision/pdf/audioInput/videoInput).
      if (capFilter) {
        models = models.filter((m) => (m.caps?.[capFilter] ?? getCaps(m.value)?.[capFilter]) === true);
        if (models.length === 0) return;
      }
      if (!parsedQuery.isEmpty) {
        const providerNameMatches = matchesSearch(group.name, parsedQuery);
        const aliasMatches = allowProviderWildcard && (
          (group.alias && matchesSearch(group.alias, parsedQuery)) ||
          (providerId && matchesSearch(providerId, parsedQuery)) ||
          matchesSearch(`${group.alias}/*`, parsedQuery)
        );

        models = models.filter((m) => {
          if (matchesSearch(m, parsedQuery)) return true;
          // If provider or alias matches, but model doesn't violate negative exclusion terms
          if (providerNameMatches || aliasMatches) {
            if (parsedQuery.negativeTerms.length > 0) {
              return matchesSearch(m, { ...parsedQuery, positiveTerms: [] });
            }
            return true;
          }
          return false;
        });

        if (models.length === 0) return;
      }
      filtered[providerId] = {
        ...group,
        models: [...models].sort((a, b) =>
          Number(addedValues.has(b.value)) - Number(addedValues.has(a.value)) || a.name.localeCompare(b.name)),
      };
    });

    return filtered;
  }, [groupedModels, parsedQuery, addedModelValues, allowProviderWildcard, capFilter, getCaps]);

  // Visible models available for batch actions (excluding placeholders)
  const visibleModels = useMemo(() => {
    const list = [];
    Object.values(filteredGroups).forEach((group) => {
      group.models.forEach((m) => {
        if (!m.isPlaceholder) {
          list.push(m);
        }
      });
    });
    return list;
  }, [filteredGroups]);

  const visibleUnadded = useMemo(() => {
    return visibleModels.filter((m) => !addedModelValues.includes(m.value));
  }, [visibleModels, addedModelValues]);

  const visibleAdded = useMemo(() => {
    return visibleModels.filter((m) => addedModelValues.includes(m.value));
  }, [visibleModels, addedModelValues]);

  const handleSelectAllVisible = () => {
    if (visibleUnadded.length === 0) return;
    if (onSelectBatch) {
      onSelectBatch(visibleUnadded);
    } else {
      visibleUnadded.forEach((model) => onSelect(model));
    }
  };

  const handleDeselectAllVisible = () => {
    if (visibleAdded.length === 0) return;
    if (onDeselectBatch) {
      onDeselectBatch(visibleAdded);
    } else if (onDeselect) {
      visibleAdded.forEach((model) => onDeselect(model));
    }
  };

  const handleSelect = (model) => {
    const value = model?.value || model?.name || model;
    const isAdded = addedModelValues.includes(value);

    if (isAdded && onDeselect) {
      onDeselect(model);
    } else {
      onSelect(model);
    }

    if (closeOnSelect) {
      onClose();
      setSearchQuery("");
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={() => {
        onClose();
        setSearchQuery("");
      }}
      title={title}
      size={size}
      className="p-4!"
      footer={null}
    >
      {/* Info bar */}
      <div className="flex items-center gap-2 mb-3 px-2.5 py-2 bg-brand-500/8 border border-brand-500/20 rounded-lg text-xs text-text-muted">
        <span className="material-symbols-outlined text-primary shrink-0" style={{ fontSize: "14px" }}>info</span>
        <span>
          {allowProviderWildcard
            ? "Click to add/remove a model, or click a provider name for wildcard (e.g. provider/*). Search supports exclusions (e.g. claude -haiku) and RegEx (/pattern/)."
            : "Click to add, click again to remove. Search supports exclusions (e.g. claude -haiku) and RegEx (/pattern/)."}
        </span>
      </div>

      {/* Search & batch actions */}
      <div className="mb-3 space-y-2">
        <div className="relative">
          <span className="material-symbols-outlined absolute left-2.5 top-1/2 -translate-y-1/2 text-text-muted text-[16px]">
            search
          </span>
          <input
            type="text"
            placeholder={
              allowProviderWildcard
                ? "Search models (e.g. claude -haiku, oc/*, /regex/)..."
                : "Search models (e.g. claude -haiku, !embed, /regex/)..."
            }
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full pl-8 pr-20 py-1.5 bg-surface border border-border rounded text-xs focus:outline-none focus:ring-1 focus:ring-primary/50"
          />
          <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1">
            {parsedQuery.isRegex && (
              <span className="text-[10px] px-1 py-0.2 rounded bg-brand-500/10 text-primary font-mono font-medium">
                regex
              </span>
            )}
            {parsedQuery.negativeTerms.length > 0 && !parsedQuery.isRegex && (
              <span className="text-[10px] px-1 py-0.2 rounded bg-amber-500/10 text-amber-500 font-mono font-medium">
                !exclude
              </span>
            )}
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                className="text-text-muted hover:text-text-main cursor-pointer p-0.5 rounded"
                title="Clear search"
              >
                <span className="material-symbols-outlined text-[14px] leading-none">close</span>
              </button>
            )}
          </div>
        </div>

        {!closeOnSelect && visibleModels.length > 0 && (
          <div className="flex items-center justify-between px-1 text-[11px] text-text-muted">
            <span className="flex items-center gap-1.5">
              <span>{visibleModels.length} {translate("models")}</span>
              {addedModelValues.length > 0 && (
                <span className="text-primary font-medium">({addedModelValues.length} {translate("selected")})</span>
              )}
            </span>
            <div className="flex items-center gap-1.5">
              {visibleUnadded.length > 0 && (
                <button
                  type="button"
                  onClick={handleSelectAllVisible}
                  className="px-2 py-0.5 rounded text-[11px] font-medium bg-brand-500/10 text-primary hover:bg-brand-500/20 transition-colors cursor-pointer"
                  title="Select all filtered models"
                >
                  {translate("Select All")} ({visibleUnadded.length})
                </button>
              )}
              {visibleAdded.length > 0 && (
                <button
                  type="button"
                  onClick={handleDeselectAllVisible}
                  className="px-2 py-0.5 rounded text-[11px] font-medium bg-border/40 text-text-muted hover:text-text-main hover:bg-border/60 transition-colors cursor-pointer"
                  title="Deselect all filtered models"
                >
                  {translate("Deselect All")} ({visibleAdded.length})
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Models grouped by provider - compact */}
      <div className="max-h-[400px] overflow-y-auto space-y-3">
        {/* Combos section - always first */}
        {filteredCombos.length > 0 && (
          <div>
            <div className="flex items-center gap-1.5 mb-1.5 sticky top-0 bg-surface py-0.5">
              <span className="material-symbols-outlined text-primary text-[14px]">layers</span>
              <span className="text-xs font-medium text-primary">Combos</span>
              <span className="text-[10px] text-text-muted">({filteredCombos.length})</span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {filteredCombos.map((combo) => {
                const isSelected = selectedModel === combo.name;
                return (
                  <button
                    key={combo.id}
                    onClick={() => handleSelect({ id: combo.name, name: combo.name, value: combo.name })}
                    className={`
                      px-2 py-1 rounded-xl text-xs font-medium transition-all border hover:cursor-pointer flex items-center gap-1
                      ${isSelected
                        ? "bg-brand-500/10 text-primary border-brand-500/40"
                        : addedModelValues.includes(combo.name)
                          ? "bg-brand-500/10 border-brand-500/40 text-primary hover:bg-brand-500/15"
                          : "bg-surface border-border text-text-main hover:border-brand-500/50 hover:bg-brand-500/5"
                      }
                    `}
                  >
                    {addedModelValues.includes(combo.name) && (
                      <span className="material-symbols-outlined leading-none" style={{ fontSize: "10px" }}>check</span>
                    )}
                    {combo.name}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Provider models */}
        {Object.entries(filteredGroups).map(([providerId, group]) => {
          const wildcardValue = `${group.alias || providerId}/*`;
          const isWildcardAdded = allowProviderWildcard && addedModelValues.includes(wildcardValue);

          return (
            <div key={providerId}>
              {/* Provider header */}
              <div className="flex items-center gap-1.5 mb-1.5 sticky top-0 bg-surface py-0.5 z-10">
                <ProviderIcon
                  src={`/providers/${providerId}.png`}
                  alt={group.name}
                  size={14}
                  fallbackText={(group.name || providerId).slice(0, 2).toUpperCase()}
                  fallbackColor={group.color}
                />
                {allowProviderWildcard ? (
                  <button
                    type="button"
                    onClick={() => handleSelect({ value: wildcardValue, name: wildcardValue })}
                    title={isWildcardAdded ? `${translate("Click to remove wildcard")} ${wildcardValue}` : `${translate("Click to allow all models from")} ${group.name} (${wildcardValue})`}
                    className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-xs font-medium transition-all cursor-pointer border ${
                      isWildcardAdded
                        ? "bg-brand-500/10 text-primary border-brand-500/40 shadow-2xs hover:bg-brand-500/90"
                        : "text-primary border-transparent hover:bg-brand-500/10 hover:border-brand-500/20"
                    }`}
                  >
                    {isWildcardAdded && (
                      <span className="material-symbols-outlined leading-none text-[12px]">check</span>
                    )}
                    <span>{group.name}</span>
                    <span className={`text-[10px] font-mono px-1 py-0.2 rounded ${isWildcardAdded ? "bg-white/20 text-white" : "text-text-muted bg-sidebar border border-border/50"}`}>
                      {wildcardValue}
                    </span>
                  </button>
                ) : (
                  <span className="text-xs font-medium text-primary">
                    {group.name}
                  </span>
                )}
                <span className="text-[10px] text-text-muted">
                  ({group.models.length})
                </span>
              </div>

            <div className="flex flex-wrap gap-1.5">
              {group.models.map((model) => {
                const isSelected = selectedModel === model.value;
                const isPlaceholder = model.isPlaceholder;
                return (
                  <button
                    key={model.value}
                    onClick={() => handleSelect(model)}
                    title={isPlaceholder ? "Select to pre-fill, then edit model ID in the input" : undefined}
                    className={`
                      px-2 py-1 rounded-xl text-xs font-medium transition-all border hover:cursor-pointer
                      ${isPlaceholder
                        ? "border-dashed border-border text-text-muted hover:border-brand-500/50 hover:text-primary bg-surface italic"
                        : isSelected
                          ? "bg-brand-500/10 text-primary border-brand-500/40"
                          : addedModelValues.includes(model.value)
                            ? "bg-brand-500/10 border-brand-500/40 text-primary hover:bg-brand-500/15"
                            : "bg-surface border-border text-text-main hover:border-brand-500/50 hover:bg-brand-500/5"
                      }
                    `}
                  >
                    <span className="flex items-center gap-1">
                      {addedModelValues.includes(model.value) && !isPlaceholder && (
                        <span className="material-symbols-outlined leading-none" style={{ fontSize: "10px" }}>check</span>
                      )}
                      {isPlaceholder ? (
                        <>
                          <span className="material-symbols-outlined text-[11px]">edit</span>
                          {model.name}
                        </>
                      ) : model.isCustom ? (
                        <>
                          {model.name}
                          <span className="text-[9px] opacity-60 font-normal">custom</span>
                          <CapacityBadges caps={getCaps(model.value)} />
                        </>
                      ) : (
                        <>
                          {model.name}
                          <CapacityBadges caps={getCaps(model.value)} />
                        </>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        );
      })}

      {catalogError ? (
        <p role="alert" className="py-4 text-center text-xs text-red-500">{translate("Could not load the model catalog. Reopen the picker to retry.")}</p>
      ) : !catalog ? (
        <p role="status" className="py-4 text-center text-xs text-text-muted">{translate("Loading models...")}</p>
      ) : (
        <>
          {catalog.catalogs.failedSupplements.length > 0 && (
            <p role="status" className="py-2 text-center text-xs text-text-muted">{translate("Some provider models are unavailable because their catalog could not be loaded.")}</p>
          )}
          {Object.keys(filteredGroups).length === 0 && filteredCombos.length === 0 && (
            <div className="py-4 text-center text-text-muted">
              <span aria-hidden="true" className="material-symbols-outlined mb-1 block text-2xl">search_off</span>
              <p className="text-xs">{translate("No models found")}</p>
            </div>
          )}
        </>
      )}
      </div>
    </Modal>
  );
}

ModelSelectModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  onClose: PropTypes.func.isRequired,
  onSelect: PropTypes.func.isRequired,
  onDeselect: PropTypes.func,
  onSelectBatch: PropTypes.func,
  onDeselectBatch: PropTypes.func,
  selectedModel: PropTypes.string,
  activeProviders: PropTypes.arrayOf(
    PropTypes.shape({
      provider: PropTypes.string.isRequired,
    })
  ),
  title: PropTypes.string,
  size: PropTypes.string,
  modelAliases: PropTypes.object,
  kindFilter: PropTypes.string,
  addedModelValues: PropTypes.arrayOf(PropTypes.string),
  closeOnSelect: PropTypes.bool,
  allowProviderWildcard: PropTypes.bool,
};
