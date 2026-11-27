import {
  createDelegatingModelProvider,
  createDsWebToolsPluginWithHandle,
  DS_WEB_FETCH_TOOL_NAME,
  DS_WEB_SEARCH_TOOL_NAME,
  loadModelsConfig,
  ModelProfileRegistry,
  resolveDefaultModelsConfigPath,
} from "../src/index.ts";
import type {
  ActiveModelSnapshot,
  DsWebToolsConflictPolicy,
  DsWebToolsPluginHandle,
  ModelProvider,
  ModelResolver,
  ModelSwitchReconciler,
  ResolvedModelTarget,
  ResolvedProfileBuild,
} from "../src/index.ts";

export interface DsWebAssemblyOptions {
  readonly enabled: boolean;
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly localization?: string;
  readonly conflictPolicy: DsWebToolsConflictPolicy;
  readonly allowedDomains?: readonly string[];
  readonly denyDomains?: readonly string[];
}

export interface AssembledModelRuntime {
  readonly registry: ModelProfileRegistry;
  readonly configPath: string;
  readonly initialModel: ActiveModelSnapshot;
  readonly initialProvider: ModelProvider;
  readonly initialContextWindow: number;
  readonly initialMaxOutputTokens: number;
  readonly initialNativeWebSearch: boolean;
  readonly mindModelProvider: ModelProvider;
  readonly dsWebBundle: DsWebToolsPluginHandle;
  readonly modelResolver: ModelResolver;
  readonly onReconcileModelSwitch: ModelSwitchReconciler;
  readonly isNativeWebSearchEffective: () => boolean;
}

function buildActiveModelSnapshot(
  resolved: ResolvedProfileBuild,
  effectiveNativeWebSearch: boolean,
  effectiveNativeWebFetch: boolean,
): ActiveModelSnapshot {
  return {
    profileId: resolved.profile.id,
    label: resolved.profile.label,
    modelId: resolved.profile.modelId,
    protocol: resolved.profile.protocol,
    endpointDigest: resolved.profile.endpointDigest,
    ...(resolved.reasoningEffort !== undefined
      ? { reasoningEffort: resolved.reasoningEffort }
      : {}),
    supportedEfforts: resolved.profile.supportedEfforts,
    contextWindow: resolved.profile.contextWindow,
    maxOutputTokens: resolved.profile.maxOutputTokens,
    nativeWebSearch: effectiveNativeWebSearch,
    ...(effectiveNativeWebFetch ? { nativeWebFetch: true } : {}),
  };
}

function createSwitchableNativeProvider(
  withoutNative: ModelProvider,
  withNative: ModelProvider,
  shouldUseNative: () => boolean,
): ModelProvider {
  return {
    modelId: withoutNative.modelId,
    ...(withoutNative.protocol !== undefined ? { protocol: withoutNative.protocol } : {}),
    ...(withoutNative.endpointDigest !== undefined
      ? { endpointDigest: withoutNative.endpointDigest }
      : {}),
    stream(params) {
      const target = shouldUseNative() ? withNative : withoutNative;
      return target.stream(params);
    },
  };
}

function createDsWebBundleForNative(
  opts: DsWebAssemblyOptions,
  requestedNativeWebSearch: boolean,
  requestedNativeWebFetch: boolean,
): DsWebToolsPluginHandle {
  return createDsWebToolsPluginWithHandle({
    ...(opts.apiKey.length > 0 ? { apiKey: opts.apiKey } : {}),
    ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.localization ? { localization: opts.localization } : {}),
    conflictPolicy: opts.conflictPolicy,
    nativeCapabilities: {
      webSearch: requestedNativeWebSearch,
      webFetch: requestedNativeWebFetch,
    },
    ...(opts.allowedDomains || opts.denyDomains
      ? {
          policy: {
            ...(opts.allowedDomains ? { allowedDomains: opts.allowedDomains } : {}),
            ...(opts.denyDomains ? { denyDomains: opts.denyDomains } : {}),
          },
        }
      : {}),
  });
}

function resolveInitialBuildWithPreference(
  registry: ModelProfileRegistry,
  preferredProfileId?: string,
  preferredEffort?: string,
): ResolvedProfileBuild {
  if (preferredProfileId) {
    const preferred = registry.getProfile(preferredProfileId);
    if (preferred) {
      const validEffort =
        preferredEffort && preferred.supportedEfforts.includes(preferredEffort)
          ? preferredEffort
          : undefined;
      try {
        return registry.resolveProfile(preferred.id, validEffort);
      } catch {
        void 0;
      }
    }
  }
  return registry.resolveProfile(registry.getDefaultProfileId());
}

export async function assembleModelRuntime(params: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly configPath?: string;
  readonly preferredProfileId?: string;
  readonly preferredEffort?: string;
  readonly mindFixedProfileId?: string;
  readonly dsWeb: DsWebAssemblyOptions;
}): Promise<AssembledModelRuntime> {
  const env = params.env ?? process.env;
  const effectiveConfigPath = params.configPath ?? resolveDefaultModelsConfigPath(env);
  const parsed = await loadModelsConfig({ configPath: effectiveConfigPath, env });
  const registry = new ModelProfileRegistry({
    config: parsed,
    env,
    reload: () => loadModelsConfig({ configPath: effectiveConfigPath, env }),
  });

  const initialBuild = resolveInitialBuildWithPreference(
    registry,
    params.preferredProfileId,
    params.preferredEffort,
  );

  let activeRequestedNativeSearch = initialBuild.profile.nativeWebSearch;
  let activeRequestedNativeFetch = initialBuild.profile.nativeWebFetch;
  let activeProviderWithoutNative = initialBuild.providerWithoutNative;
  let dsWebHandleRef: DsWebToolsPluginHandle = createDsWebBundleForNative(
    params.dsWeb,
    activeRequestedNativeSearch,
    activeRequestedNativeFetch,
  );

  const isNativeWebSearchEffectiveFor = (
    requestedNative: boolean,
    handle: DsWebToolsPluginHandle | null,
  ): boolean => {
    if (!requestedNative) return false;
    const status = handle?.getStatus();
    if (status?.active && status.registeredTools.includes(DS_WEB_SEARCH_TOOL_NAME)) {
      return false;
    }
    return true;
  };

  const isNativeWebToolsEffectiveFor = (
    requestedSearch: boolean,
    requestedFetch: boolean,
    handle: DsWebToolsPluginHandle | null,
  ): boolean => {
    if (!requestedSearch && !requestedFetch) return false;
    const status = handle?.getStatus();
    if (
      status?.active &&
      ((requestedSearch && status.registeredTools.includes(DS_WEB_SEARCH_TOOL_NAME)) ||
        (requestedFetch && status.registeredTools.includes(DS_WEB_FETCH_TOOL_NAME)))
    ) {
      return false;
    }
    return true;
  };

  const isNativeWebSearchEffective = (): boolean =>
    isNativeWebSearchEffectiveFor(activeRequestedNativeSearch, dsWebHandleRef);

  const buildWrappedProvider = (build: ResolvedProfileBuild): ModelProvider => {
    if (!build.profile.nativeWebSearch && !build.profile.nativeWebFetch) {
      return build.provider;
    }
    return createSwitchableNativeProvider(
      build.providerWithoutNative,
      build.provider,
      () =>
        isNativeWebToolsEffectiveFor(
          activeRequestedNativeSearch,
          activeRequestedNativeFetch,
          dsWebHandleRef,
        ),
    );
  };

  const initialSuppressNative =
    params.dsWeb.enabled &&
    params.dsWeb.apiKey.length > 0 &&
    params.dsWeb.conflictPolicy === "force_plugin";
  const initialNativeSearchEffective = activeRequestedNativeSearch && !initialSuppressNative;
  const initialNativeFetchEffective = activeRequestedNativeFetch && !initialSuppressNative;
  const initialProvider = buildWrappedProvider(initialBuild);
  const initialModel = buildActiveModelSnapshot(
    initialBuild,
    initialNativeSearchEffective,
    initialNativeFetchEffective,
  );

  const fixedMindProfileId = params.mindFixedProfileId?.trim() || undefined;
  let fixedMindProvider: ModelProvider | null = null;
  if (fixedMindProfileId) {
    fixedMindProvider = registry.resolveProfile(fixedMindProfileId).providerWithoutNative;
  }

  const mindModelProvider = createDelegatingModelProvider(() => {
    return fixedMindProvider ?? activeProviderWithoutNative;
  });

  const modelResolver: ModelResolver = {
    listProfiles: () => registry.listProfiles(),
    resolve: (profileId, effort): ResolvedModelTarget => {
      const built = registry.resolveProfile(profileId, effort);
      const nextSuppress =
        params.dsWeb.enabled &&
        params.dsWeb.apiKey.length > 0 &&
        params.dsWeb.conflictPolicy === "force_plugin";
      const nextNativeSearchEffective = built.profile.nativeWebSearch && !nextSuppress;
      const nextNativeFetchEffective = built.profile.nativeWebFetch && !nextSuppress;
      const wrapped = buildWrappedProvider(built);
      return {
        activeModel: buildActiveModelSnapshot(
          built,
          nextNativeSearchEffective,
          nextNativeFetchEffective,
        ),
        provider: wrapped,
        providerWithoutNative: built.providerWithoutNative,
        contextPressure: {
          contextWindow: built.profile.contextWindow,
          maxOutputTokens: built.profile.maxOutputTokens,
        },
        loopGuard: {
          maxTotalTokens: built.profile.contextWindow * 4,
          maxConsecutiveDuplicates: 3,
        },
      };
    },
    reload: () => registry.reloadFromDisk(),
  };

  const onReconcileModelSwitch: ModelSwitchReconciler = ({ next, target }, api) => {
    const profileDef = registry.getProfile(next.profileId);
    const nextRequestedNativeSearch = profileDef
      ? profileDef.nativeWebSearch
      : next.nativeWebSearch;
    const nextRequestedNativeFetch = profileDef
      ? profileDef.nativeWebFetch
      : Boolean(next.nativeWebFetch);
    const prevRequestedNativeSearch = activeRequestedNativeSearch;
    const prevRequestedNativeFetch = activeRequestedNativeFetch;
    const dsPluginMeta = api.listPlugins().find((p) => p.name === "ds-web-tools");

    const needsDsWebRebuild =
      (prevRequestedNativeSearch !== nextRequestedNativeSearch ||
        prevRequestedNativeFetch !== nextRequestedNativeFetch) &&
      dsPluginMeta !== undefined &&
      params.dsWeb.apiKey.length > 0 &&
      params.dsWeb.conflictPolicy === "yield_to_native";

    let nextBundle: DsWebToolsPluginHandle | null = null;
    if (needsDsWebRebuild) {
      nextBundle = createDsWebBundleForNative(
        params.dsWeb,
        nextRequestedNativeSearch,
        nextRequestedNativeFetch,
      );
      api.replacePlugin("ds-web-tools", nextBundle.plugin);
    }

    api.onCommit(() => {
      if (nextBundle) {
        dsWebHandleRef = nextBundle;
      }
      activeRequestedNativeSearch = nextRequestedNativeSearch;
      activeRequestedNativeFetch = nextRequestedNativeFetch;
      if (target.providerWithoutNative) {
        activeProviderWithoutNative = target.providerWithoutNative;
      }
    });
  };

  return {
    registry,
    configPath: effectiveConfigPath,
    initialModel,
    initialProvider,
    initialContextWindow: initialBuild.profile.contextWindow,
    initialMaxOutputTokens: initialBuild.profile.maxOutputTokens,
    initialNativeWebSearch: initialNativeSearchEffective,
    mindModelProvider,
    dsWebBundle: dsWebHandleRef,
    modelResolver,
    onReconcileModelSwitch,
    isNativeWebSearchEffective,
  };
}
