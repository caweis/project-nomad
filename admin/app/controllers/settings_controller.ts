import { isLocalNetworkRequest } from '../middleware/local_network_only_middleware.js'
import KVStore from '#models/kv_store';
import { BenchmarkService } from '#services/benchmark_service';
import { DockerService } from '#services/docker_service';
import { MapService } from '#services/map_service';
import { OllamaService } from '#services/ollama_service';
import { SystemService } from '#services/system_service';
import { getSettingSchema, updateSettingSchema, validateSettingValue } from '#validators/settings';
import env from '#start/env';
import { inject } from '@adonisjs/core';
import type { HttpContext } from '@adonisjs/core/http'
import { assertNotPrivateUrl } from '../validators/common.js'
import { normalizeCustomUrl } from '../../util/custom_url.js'

@inject()
export default class SettingsController {
    constructor(
        private systemService: SystemService,
        private mapService: MapService,
        private benchmarkService: BenchmarkService,
        private ollamaService: OllamaService
    ) { }

    async system({ inertia }: HttpContext) {
        const systemInfo = await this.systemService.getSystemInfo();
        return inertia.render('settings/system', {
            system: {
                info: systemInfo
            },
            // Frontend uses this to hide container-management buttons that
            // wouldn't work against a native Homebrew Ollama install
            // (configured via the OLLAMA_HOST env var on the macOS distro).
            isNativeOllama: DockerService.isNativeOllama(),
        });
    }

  // Supply Depot props are assembled here so the service catalog, native
  // Ollama state, and home pin overrides come from their canonical sources.
    private async buildSupplyDepotProps() {
    // Link tiles are left out of Supply Depot. They are home-screen shortcuts with no
        // container, so every per-app action here (Start, Stop, Update, Uninstall, auto-update)
        // would act on something that does not exist; they are edited and removed on the home
        // screen instead. (Upstream's Supply Depot does not filter them out.)
        const allServices = await this.systemService.getServices({ installedOnly: false });
        const services = allServices.filter((service) => !service.is_link_tile);
        const isNativeOllama = DockerService.isNativeOllama();
        // Which backend the host CLI selected ('omlx' | 'ollama'). Both set
        // OLLAMA_HOST (so isNativeOllama is true for both), so the pages need this
        // to tell them apart on the "AI Assistant" card: on 'omlx' chat runs on
        // Apple MLX and Ollama is only the embeddings sidecar, so an Ollama
        // "Update" must NOT be offered (it wouldn't touch the chat engine); on
        // 'ollama' the host-side Ollama upgrade IS the chat-engine update.
        // Defaults to 'ollama'.
        const aiBackend = env.get('NOMAD_AI_BACKEND') ?? 'ollama';
        // The "AI Assistant" Version cell can't use the seeder's container-image
        // tag (ollama/ollama:0.15.2): on 'omlx' chat runs on Apple MLX (wrong
        // engine) and on 'ollama' the real version is the host daemon's, not the
        // bundled tag. On the host-Ollama backend, probe the native daemon's
        // /api/version so the page shows the actual installed version; on omlx
        // the frontend shows the engine name ("Apple MLX") so we skip the probe
        // entirely (it would answer for the embeddings sidecar, not the chat
        // engine). null/undefined when unreachable — the frontend shows a
        // neutral placeholder rather than a stale number.
        const aiAssistantVersion = (isNativeOllama && aiBackend === 'ollama')
            ? (await this.ollamaService.getNativeServerVersion()) ?? undefined
            : undefined;
        // Per-app home pin overrides (issue #44): deckKey -> explicit pinned
        // state. The Supply Depot menu reads this to show "Pin to home" vs
        // "Unpin from home" per installed app and toggles it via the shared
        // POST /api/home/pins endpoint. Default {} so apps with no override show
        // their display_order-rule state. Keyed on service_name (the deckKey for
        // service rows).
        const pins = (await KVStore.getValue('home.pins')) ?? {};
        return {
            system: { services },
            pins,
            // Frontend uses this to gate ALL row actions for nomad_ollama
            // (Start / Stop / Restart / Force Reinstall / Update). Each one
            // routes through DockerService.affectService or updateService,
            // both of which refuse with a "manage via CLI" error on native
            // Ollama. Hiding the buttons skips the dead-end UX entirely.
            isNativeOllama,
            aiBackend,
            // Real native-daemon version for the host-Ollama backend (see above).
            aiAssistantVersion,
        };
    }

  // Top-level card catalog. The old /settings/apps URL redirects here.
    async supplyDepot({ inertia }: HttpContext) {
        return inertia.render('settings/supply-depot', await this.buildSupplyDepotProps());
    }
    
    async legal({ inertia }: HttpContext) {
        return inertia.render('settings/legal');
    }

    async support({ inertia }: HttpContext) {
        return inertia.render('settings/support');
    }

    async maps({ inertia }: HttpContext) {
        const baseAssetsCheck = await this.mapService.ensureBaseAssets();
        const regionFiles = await this.mapService.listRegions();
    const worldBasemapExists = await this.mapService.checkWorldBasemapExists()
        return inertia.render('settings/maps', {
            maps: {
                baseAssetsExist: baseAssetsCheck,
        worldBasemapExists,
                regionFiles: regionFiles.files
            }
        });
    }

    async models({ inertia }: HttpContext) {
        const availableModels = await this.ollamaService.getAvailableModels({ sort: 'pulls', recommendedOnly: false, query: null, limit: 15 });
        const installedModels = await this.ollamaService.getModels();
        const chatSuggestionsEnabled = await KVStore.getValue('chat.suggestionsEnabled')
        const aiAssistantCustomName = await KVStore.getValue('ai.assistantCustomName')
        const autoThinking = await KVStore.getValue('ai.autoThinking')
    const responseStyle = await KVStore.getValue('ai.responseStyle')
        const ragEnabled = await KVStore.getValue('rag.enabled')
    const minRelevance = await KVStore.getValue('rag.minRelevance')
    const relevanceCheck = await KVStore.getValue('rag.relevanceCheck')
        const tasksModel = await KVStore.getValue('ai.tasksModel')
        const contextWindow = await KVStore.getValue('ai.contextWindow')
        return inertia.render('settings/models', {
            models: {
                availableModels: availableModels?.models || [],
                installedModels: installedModels || [],
                settings: {
                    chatSuggestionsEnabled: chatSuggestionsEnabled ?? false,
                    aiAssistantCustomName: aiAssistantCustomName ?? '',
                    // Global default for model thinking/reasoning (off by default). #1079
                    autoThinking: autoThinking ?? false,
          responseStyle: responseStyle ?? 'auto',
                    // Knowledge base retrieval master switch (#1247). Unset
                    // means ON, so installs predating the toggle keep
                    // retrieving — same default as the server-side read.
                    ragEnabled: ragEnabled ?? true,
          minRelevance: minRelevance ?? 'auto',
          relevanceCheck: relevanceCheck ?? false,
                    // Model for short ancillary work — chat titles, suggestion
                    // chips, RAG query rewriting (#1244). '' means "use the chat
                    // model", the behaviour from before the setting existed. The
                    // page marks over-cap models unselectable; the backend
                    // refuses them again at call time (pickTasksModel).
                    tasksModel: tasksModel ?? '',
                    // Ceiling on the per-reply context window (#1253). 'auto'
                    // lets ContextWindowService size it per model from what
                    // /api/show reports. An explicit rung only ever LOWERS the
                    // window: a model that was not trained that long still wins.
                    contextWindow: contextWindow ?? 'auto',
                }
            },
            // Frontend uses this to hide the GPU-passthrough-failed "Reinstall
            // AI Assistant" banner + button. Forcing a Docker reinstall against
            // a native Homebrew Ollama install just produces a misleading error.
            isNativeOllama: DockerService.isNativeOllama(),
            // Which backend the host CLI selected ('omlx' | 'ollama'). Both set
            // OLLAMA_HOST (so isNativeOllama is true for both), but only the
            // 'ollama' backend serves chat from Ollama — on 'omlx', chat runs on
            // Apple MLX and Ollama is just the embeddings sidecar. The page uses
            // this to label the banner accurately. Defaults to 'ollama'.
            aiBackend: env.get('NOMAD_AI_BACKEND') ?? 'ollama',
        });
    }

    async update({ inertia }: HttpContext) {
        const updateInfo = await this.systemService.checkLatestVersion();
        return inertia.render('settings/update', {
            system: {
                updateAvailable: updateInfo.updateAvailable,
                latestVersion: updateInfo.latestVersion,
                currentVersion: updateInfo.currentVersion
            },
            // Frontend uses this to hide the self-update Start button on the
            // macOS distro. Admin's built-in update path tries to rewrite
            // compose.yaml image tags but only knows the
            // ghcr.io/crosstalk-solutions/* tag pattern — it can't update
            // caweis/* images, so it silently fails ("Failed to update
            // compose.yml image tag — check logs"). The right path on the
            // macOS distro is `nomad upgrade compose` on the host.
            isNativeOllama: DockerService.isNativeOllama(),
            // Backend-aware "Update AI Assistant": on omlx the chat engine is
            // Apple MLX (host action upgrade-omlx); on ollama it's native Ollama
            // (upgrade-ollama). Defaults to 'ollama' when unset.
            aiBackend: env.get('NOMAD_AI_BACKEND') ?? 'ollama',
        });
    }

    async zim({ inertia }: HttpContext) {
        return inertia.render('settings/zim/index')
    }

    async zimRemote({ inertia }: HttpContext) {
        return inertia.render('settings/zim/remote-explorer');
    }

    async benchmark({ inertia }: HttpContext) {
        const latestResult = await this.benchmarkService.getLatestResult();
        const status = this.benchmarkService.getStatus();
        return inertia.render('settings/benchmark', {
            benchmark: {
                latestResult,
                status: status.status,
                currentBenchmarkId: status.benchmarkId
            }
        });
    }

  async advanced({ inertia }: HttpContext) {
    return inertia.render('settings/advanced', {
      advanced: {
        serviceLogsUrl: (await KVStore.getValue('ui.serviceLogsUrl')) ?? '',
        internetStatusTestUrl: (await KVStore.getValue('system.internetStatusTestUrl')) ?? '',
        internetStatusTestUrlEnvOverride: Boolean(env.get('INTERNET_STATUS_TEST_URL')?.trim()),
      },
    })
  }

    async getSetting({ request, response }: HttpContext) {
        // Validate `key` against SETTINGS_KEYS enum so the endpoint can't be
        // used to probe arbitrary KV keys. Ports upstream b183bc6.
        const { key } = await getSettingSchema.validate({ key: request.qs().key });
        const value = await KVStore.getValue(key);
        return response.status(200).send({ key, value });
    }

  async updateSetting({ request, response }: HttpContext) {
    const reqData = await request.validateUsing(updateSettingSchema)
    if (
      reqData.key === 'system.internetStatusTestUrl' &&
      !isLocalNetworkRequest(request).permitted
    ) {
      return response.status(403).send({
        success: false,
        message: 'Change the internet test URL from a device on your local network.',
      })
    }
    // Per-key value-format check (HH:MM windows, cool-off range, byte cap)
    // beyond the generic key-enum validation — reject before persisting.
    const valueError = validateSettingValue(reqData.key, reqData.value)
    if (valueError) {
      return response.status(422).send({ success: false, message: valueError })
    }
    if (reqData.key === 'system.internetStatusTestUrl' && reqData.value?.toString().trim()) {
      try {
        assertNotPrivateUrl(String(reqData.value).trim())
      } catch {
        return response.status(422).send({
          success: false,
          message: 'Test URL cannot use localhost or a link-local address.',
        })
      }
    }
    // Normalize the stored href as well as the form input. Whitespace-only
    // API values must clear the override just like an empty form field.
    const value =
      reqData.key === 'ui.serviceLogsUrl'
        ? normalizeCustomUrl(reqData.value)
        : reqData.key === 'system.internetStatusTestUrl'
          ? String(reqData.value ?? '').trim()
          : reqData.value
    await this.systemService.updateSetting(reqData.key, value)
    return response.status(200).send({ success: true, message: 'Setting updated successfully' })
  }
}
