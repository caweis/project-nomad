import * as benchmark from '#validators/benchmark'
import * as chat from '#validators/chat'
import * as common from '#validators/common'
import { conditionDrugsValidator } from '#validators/conditions'
import * as download from '#validators/download'
import * as drugs from '#validators/drug_reference'
import * as inventory from '#validators/inventory'
import * as link from '#validators/link_tile'
import * as markers from '#validators/map_marker'
import { updateNomadMdSchema } from '#validators/nomad_md'
import * as ollama from '#validators/ollama'
import * as rag from '#validators/rag'
import * as plans from '#validators/scenarios'
import * as settings from '#validators/settings'
import * as workshop from '#validators/stl_library'
import * as system from '#validators/system'
import * as zim from '#validators/zim'
import { HOST_COMMANDS } from '../../constants/host_commands.js'
import { CHAT_IMAGE_LIMITS } from '../../constants/chat_images.js'
import { STL_CATEGORIES } from '../../types/stl_library.js'
import {
  array,
  binary,
  boolean,
  inputSchema,
  object,
  string,
  type Schema,
  type Validator,
} from './schema.js'

export interface ResponseDoc {
  description: string
  content?: Record<string, { schema?: Schema }>
}

export interface OperationDoc {
  summary: string
  description?: string
  input?: Validator | Schema
  extraInput?: Record<string, Schema>
  params?: Record<string, Schema>
  multipart?: Schema
  responses?: Record<string, ResponseDoc>
  errors?: number[]
}

export function json(description: string, schema?: Schema): ResponseDoc {
  return { description, content: { 'application/json': schema ? { schema } : {} } }
}

const id: Schema = { type: 'integer', minimum: 1 }
const ids = { id }
const stepIds = { id, planId: id }
const hostCommand = { cmd: { type: 'string', enum: [...HOST_COMMANDS] } }
const message = object({ message: string })
const success = object({ success: boolean })
const saved = object({ success: boolean, id })
const timestamp = { type: 'string', format: 'date-time' }
const session = { id: string, title: string, model: { type: ['string', 'null'] }, timestamp }
const chatMessage = object(
  {
    id: string,
    role: { type: 'string', enum: ['system', 'user', 'assistant'] },
    content: string,
    timestamp,
    sources: array(object({ title: string, source: string, date: string }, ['title'])),
  },
  ['id', 'role', 'content', 'timestamp']
)
const png: ResponseDoc = { description: 'PNG image', content: { 'image/png': { schema: binary } } }
const namedCollection: Schema = { type: 'string', minLength: 1 }
const collection: Schema = { type: ['string', 'null'] }
const ingestJob = object({ success: boolean, created: boolean, message: string })

export const health: OperationDoc = {
  summary: 'Check appliance health',
  responses: {
    200: json('The appliance is responding', object({ status: { const: 'ok', type: 'string' } })),
  },
}

// Descriptions follow the action when its route or group prefix changes. The
// generator gets methods, paths and local-network middleware from the router.
export const operations: Record<string, Record<string, OperationDoc | string>> = {
  HomeController: {
    setPin: { summary: 'Pin or unpin a home tile', input: settings.setPinSchema },
  },
  WorkshopController: {
    update: {
      summary: 'Update workshop file metadata',
      input: workshop.updateStlFileValidator,
      params: ids,
      errors: [400, 404],
    },
    destroy: { summary: 'Delete a workshop file', params: ids, errors: [400, 404] },
    batch: {
      summary: 'Edit or delete a batch of workshop files',
      input: workshop.batchWorkshopValidator,
      errors: [400],
    },
    download: {
      summary: 'Download the original workshop file',
      params: ids,
      responses: {
        200: {
          description: 'Original file in its stored format',
          content: { '*/*': { schema: binary } },
        },
      },
      errors: [400, 404],
    },
    thumbnail: {
      summary: 'Get the workshop file thumbnail',
      params: ids,
      responses: { 200: png },
      errors: [400, 404],
    },
    pdfPage: {
      summary: 'Get a PDF page preview',
      params: { id, page: id },
      responses: { 200: png },
      errors: [404],
    },
    pdfText: { summary: 'Read the text extracted from a PDF', params: ids, errors: [404] },
    scan: { summary: 'Scan the workshop library', errors: [500] },
    acknowledgeRights: {
      summary: 'Acknowledge workshop usage rights',
      responses: { 200: json('Acknowledged', success) },
    },
    uploadPermitted: 'Check whether this client can upload workshop files',
    upload: {
      summary: 'Upload workshop files',
      multipart: object(
        {
          files: { ...array(binary), minItems: 1 },
          category: { type: 'string', enum: [...STL_CATEGORIES] },
        },
        ['files']
      ),
      errors: [400, 503],
    },
    uploadThumbnail: {
      summary: 'Upload a PNG thumbnail',
      params: ids,
      multipart: object({ thumbnail: binary }),
      errors: [400, 404, 503],
    },
  },
  DrugReferenceController: {
    search: { summary: 'Search drug labels', input: drugs.searchDrugValidator, errors: [400] },
    status: 'Read the drug label import status',
    interactionsApi: {
      summary: 'Compare interaction sections of drug labels',
      input: drugs.interactionsValidator,
      errors: [400],
    },
    download: {
      summary: 'Download the drug label dataset',
      responses: { 200: json('Download job status', ingestJob) },
      errors: [500],
    },
    ingest: {
      summary: 'Import previously downloaded drug labels',
      responses: { 200: json('Import job status', ingestJob) },
      errors: [404, 500],
    },
    resetIngest: {
      summary: 'Restart the drug label import',
      responses: { 200: json('Import job status', ingestJob) },
      errors: [404, 500],
    },
    ingestLog: {
      summary: 'Read recent drug label import messages',
      input: object(
        {
          lines: {
            type: 'integer',
            description: 'Defaults to 400 lines and caps the result at 2000.',
          },
        },
        []
      ),
      errors: [404],
    },
  },
  ConditionsController: {
    drugsApi: {
      summary: 'Look up nonprescription drugs for a condition',
      description: 'Supply either a condition slug or a search phrase.',
      input: conditionDrugsValidator,
      errors: [400, 404],
    },
  },
  InventoryController: {
    store: {
      summary: 'Add an inventory item',
      input: inventory.createInventoryItemValidator,
      responses: { 200: json('Saved item', saved) },
      errors: [400],
    },
    update: {
      summary: 'Update an inventory item',
      input: inventory.updateInventoryItemValidator,
      params: ids,
      responses: { 200: json('Updated', success) },
      errors: [400, 404],
    },
    destroy: {
      summary: 'Delete an inventory item',
      params: ids,
      responses: { 200: json('Deleted', success) },
      errors: [400, 404],
    },
  },
  ScenarioPlanController: {
    store: {
      summary: 'Create a scenario plan',
      input: plans.createPlanValidator,
      responses: { 200: json('Saved plan', saved) },
    },
    update: {
      summary: 'Update a scenario plan',
      input: plans.updatePlanValidator,
      params: ids,
      errors: [400, 404],
    },
    destroy: { summary: 'Delete a scenario plan', params: ids, errors: [400, 404] },
    storeStep: {
      summary: 'Add a step to a plan',
      input: plans.createStepValidator,
      params: { planId: id },
      responses: { 200: json('Saved step', saved) },
      errors: [400, 404],
    },
    updateStep: {
      summary: 'Update a plan step',
      input: plans.updateStepValidator,
      params: stepIds,
      errors: [400, 404],
    },
    toggleStep: {
      summary: 'Set completion of a plan step',
      input: plans.toggleStepValidator,
      params: stepIds,
      errors: [400, 404],
    },
    destroyStep: { summary: 'Delete a plan step', params: stepIds, errors: [400, 404] },
  },
  EasySetupController: {
    listCuratedCategories: 'List content categories for setup',
    refreshManifests: 'Refresh the ZIM, map and Wikipedia catalogs',
  },
  CollectionUpdatesController: {
    checkForUpdates: 'Check installed collections for updates',
    applyUpdate: {
      summary: 'Apply one collection update',
      input: common.applyContentUpdateValidator,
    },
    applyAllUpdates: {
      summary: 'Apply a batch of collection updates',
      input: common.applyAllContentUpdatesValidator,
    },
    autoStatus: 'Read automatic content update status',
    runAutoNow: 'Queue the automatic content update check',
  },
  GrocyController: {
    testConnection: 'Test the Grocy food readiness connection',
    setEnabled: {
      summary: 'Enable or disable Grocy food readiness',
      input: object({ enabled: boolean }, []),
    },
  },
  MapsController: {
    listCountries: 'List countries available for offline map extraction',
    listCountryGroups: 'List continent groups for country maps',
    extractPreflight: {
      summary: 'Estimate a country map download',
      input: common.mapExtractPreflightValidator,
      errors: [504, 422],
    },
    extractRegion: {
      summary: 'Queue country map extraction',
      input: common.mapExtractValidator,
      errors: [422],
    },
    listRegions: 'List installed map regions',
    styles: 'Get styles for the offline map',
    listCuratedCollections: 'List curated map collections',
    fetchLatestCollections: 'Refresh the curated map catalog',
    downloadBaseAssets: {
      summary: 'Download base map assets',
      input: common.remoteDownloadValidatorOptional,
    },
    setupWorldBasemap: { summary: 'Set up the world base map', errors: [500] },
    downloadRemote: { summary: 'Download a remote map', input: common.remoteDownloadValidator },
    downloadRemotePreflight: {
      summary: 'Inspect a remote map before downloading',
      input: common.remoteDownloadValidator,
    },
    downloadCollection: {
      summary: 'Download a map collection',
      input: common.downloadCollectionValidator,
    },
    listMarkers: 'List saved map markers',
    createMarker: { summary: 'Create a map marker', input: markers.createMapMarkerValidator },
    updateMarker: {
      summary: 'Update a map marker',
      input: markers.updateMapMarkerValidator,
      params: ids,
      errors: [404],
    },
    deleteMarker: { summary: 'Delete a map marker', params: ids, errors: [404] },
    delete: {
      summary: 'Delete a map file',
      input: common.filenameParamValidator,
      errors: [404, 409],
    },
  },
  DocsController: { list: 'List the appliance documentation' },
  DownloadsController: {
    index: 'List download jobs',
    retryJob: 'Retry a failed download',
    cancelJob: { summary: 'Cancel a download', errors: [409] },
    removeJob: { summary: 'Remove a download job', errors: [409] },
    filetype: {
      summary: 'List download jobs by file type',
      input: download.downloadJobsByFiletypeSchema,
    },
  },
  OllamaController: {
    chat: {
      summary: 'Send a chat message to a local model',
      description:
        'For image input, send the chat request as JSON text in the payload field and attach the images. Set stream to true to receive server-sent events.',
      input: ollama.chatSchema,
      multipart: object({
        payload: {
          type: 'string',
          contentMediaType: 'application/json',
          contentSchema: inputSchema(ollama.chatSchema),
        },
        images: { ...array(binary), minItems: 1, maxItems: CHAT_IMAGE_LIMITS.maxImages },
      }),
      responses: {
        200: {
          description: 'Model reply, or streamed events when stream is true',
          content: {
            'application/json': { schema: { type: 'object' } },
            'text/event-stream': { schema: string },
          },
        },
      },
      errors: [422],
    },
    availableModels: {
      summary: 'List models available for download',
      input: ollama.getAvailableModelsSchema,
    },
    dispatchModelDownload: { summary: 'Queue a model download', input: download.modelNameSchema },
    deleteModel: { summary: 'Delete an installed model', input: download.modelNameSchema },
    installedModels: 'List installed models and their capabilities',
  },
  NomadMdController: {
    show: {
      summary: 'Read the appliance AI instructions',
      responses: { 200: json('NOMAD.md content', object({ content: string })) },
    },
    update: { summary: 'Save the appliance AI instructions', input: updateNomadMdSchema },
  },
  HostCommandsController: {
    dispatch: {
      summary: 'Queue an appliance maintenance command',
      params: hostCommand,
      errors: [400, 500],
    },
    status: {
      summary: 'Read a maintenance command’s status',
      params: hostCommand,
      errors: [400, 500],
    },
  },
  ChatsController: {
    index: {
      summary: 'List chat sessions',
      responses: {
        200: json(
          'Sessions ordered by most recent activity',
          array(object({ ...session, lastMessage: { type: 'null' } }))
        ),
      },
    },
    store: {
      summary: 'Create a chat session',
      input: chat.createSessionSchema,
      responses: { 201: json('Created session', object(session)) },
      errors: [500],
    },
    show: {
      summary: 'Get a chat session and its messages',
      params: ids,
      responses: {
        200: json('Chat session', object({ ...session, messages: array(chatMessage) })),
      },
      errors: [404],
    },
    update: {
      summary: 'Edit a chat session',
      params: ids,
      input: chat.updateSessionSchema,
      responses: { 200: json('Updated session', object(session)) },
      errors: [500],
    },
    destroy: {
      summary: 'Delete a chat session',
      params: ids,
      responses: { 204: { description: 'Deleted session' } },
      errors: [500],
    },
    destroyAll: { summary: 'Delete all chat sessions', errors: [500] },
    addMessage: {
      summary: 'Append a message to a chat session',
      params: ids,
      input: chat.addMessageSchema,
      responses: { 201: json('Saved message', chatMessage) },
      errors: [500],
    },
    suggestions: {
      summary: 'Get suggested chat prompts',
      responses: { 200: json('Chat prompts', object({ suggestions: array(string) })) },
    },
  },
  MeshController: {
    status: { summary: 'Read Mesh Bridge status', errors: [502] },
    messages: { summary: 'List mesh messages', errors: [502] },
    send: {
      summary: 'Send a mesh message',
      input: object({ body: string, to: string }, ['body']),
      errors: [422, 502],
    },
  },
  RagController: {
    reembedAll: {
      summary: 'Re-embed eligible knowledge base files',
      description:
        'Requires explicit confirmation. Preserves original files, browse-only decisions, collections and search switches.',
      input: object({ confirmed: { type: 'boolean', enum: [true] } }),
      responses: { 202: json('Recovery jobs queued') },
      errors: [409, 422, 503],
    },
    resetAndRebuild: {
      summary: 'Reset and rebuild the search index',
      description:
        'Requires the exact confirmation RESET. Preserves original documents and refuses a busy indexing queue.',
      input: object({ confirmation: { type: 'string', const: 'RESET' } }),
      responses: { 202: json('Index reset and recovery jobs queued') },
      errors: [409, 422, 503],
    },
    upload: {
      summary: 'Upload a knowledge base file',
      multipart: object({ file: binary, collection }, ['file']),
      responses: { 202: json('File accepted for processing') },
      errors: [400],
    },
    getStoredFiles: 'List knowledge base files',
    deleteFile: {
      summary: 'Delete a knowledge base file',
      input: rag.deleteFileSchema,
      errors: [500],
    },
    embedFile: {
      summary: 'Queue a file for embedding',
      input: rag.embedFileSchema,
      responses: { 202: json('Embedding queued', message) },
    },
    setFileActive: {
      summary: 'Set whether search uses a file',
      input: object({ source: string, active: boolean }),
      errors: [400, 404, 500],
    },
    setKnowledgeCollectionActive: {
      summary: 'Set whether search uses a named collection',
      input: object({ collection: namedCollection, active: boolean }),
      errors: [400, 500],
    },
    estimateBatch: { summary: 'Estimate a batch of embeddings', input: rag.estimateBatchSchema },
    getActiveJobs: 'List active embedding jobs',
    getJobStatus: {
      summary: 'Get the embedding job for a file',
      input: rag.getJobStatusSchema,
      errors: [404],
    },
    scanAndSync: 'Scan and synchronize the knowledge base',
    getKnowledgeCollections: 'List knowledge base collections',
    updateFileCollection: {
      summary: 'Assign a file to a collection',
      input: object({ source: string, collection }, ['source']),
      errors: [400, 500],
    },
    renameKnowledgeCollection: {
      summary: 'Rename a collection',
      input: object({ oldName: namedCollection, newName: namedCollection }),
      errors: [400, 500],
    },
    deleteKnowledgeCollection: {
      summary: 'Delete a collection',
      input: object({ name: namedCollection }),
      errors: [400, 500],
    },
  },
  SystemController: {
    getDebugInfo: 'Get appliance diagnostics',
    getSystemInfo: 'Get system information',
    getCandidateDrive: 'Check for a candidate data drive',
    getInternetStatus: 'Check internet connectivity',
    getServices: 'List installed services',
    affectService: {
      summary: 'Start, stop or restart a service',
      input: system.affectServiceValidator,
    },
    installService: {
      summary: 'Install a service',
      input: system.installServiceValidator,
      errors: [400],
    },
    forceReinstallService: {
      summary: 'Reinstall a service',
      input: system.installServiceValidator,
    },
    checkServiceUpdates: 'Check installed services for updates',
    getAvailableVersions: { summary: 'List versions available for a service', errors: [404, 500] },
    updateService: {
      summary: 'Update a service to a selected version',
      input: system.updateServiceValidator,
      errors: [400],
    },
    preflightCheck: {
      summary: 'Check service install requirements',
      input: system.preflightValidator,
      errors: [404],
    },
    suggestCustomPort: 'Suggest a port for a custom app',
    preflightCustomApp: {
      summary: 'Check custom app requirements',
      input: system.preflightCustomValidator,
    },
    createCustomApp: {
      summary: 'Create a custom app',
      input: system.customAppValidator,
      errors: [400, 409, 422],
    },
    updateCustomApp: {
      summary: 'Edit a custom app',
      input: system.updateCustomAppValidator,
      errors: [400, 403, 404, 409, 422],
    },
    updateCustomApp_pullLatest: {
      summary: 'Update a custom app image',
      input: system.installServiceValidator,
      errors: [400, 403, 404],
    },
    deleteCustomApp: {
      summary: 'Delete a custom app',
      input: system.deleteCustomAppValidator,
      errors: [403, 404],
    },
    getCustomApp: { summary: 'Get custom app details', errors: [403, 404] },
    setServiceCustomUrl: {
      summary: 'Set the launch URL for a service',
      input: system.setServiceCustomUrlValidator,
      errors: [403, 404, 422],
    },
    setServiceAutoUpdate: {
      summary: 'Set automatic updates for a service',
      input: system.setServiceAutoUpdateValidator,
      errors: [404],
    },
    createLinkTile: {
      summary: 'Create a home screen link',
      input: link.createLinkTileValidator,
      responses: { 201: json('Created link') },
      errors: [409, 422],
    },
    updateLinkTile: {
      summary: 'Update a home screen link',
      input: link.updateLinkTileValidator,
      errors: [403, 404, 422],
    },
    deleteLinkTile: {
      summary: 'Delete a home screen link',
      input: link.deleteLinkTileValidator,
      errors: [403, 404],
    },
    getServiceLogs: {
      summary: 'Read recent logs for a managed service',
      input: system.serviceLogsValidator,
      errors: [404],
    },
    getServiceStats: { summary: 'Get resource usage for a service', errors: [404] },
    subscribeToReleaseNotes: {
      summary: 'Subscribe an email address to release notes',
      input: system.subscribeToReleaseNotesValidator,
    },
    checkLatestVersion: {
      summary: 'Check the latest appliance version',
      input: system.checkLatestVersionValidator,
    },
    requestSystemUpdate: { summary: 'Request an appliance update', errors: [409, 503] },
    getSystemUpdateStatus: 'Read appliance update status',
    getSystemUpdateLogs: 'Read appliance update logs',
  },
  SettingsController: {
    getSetting: { summary: 'Read an appliance setting', input: settings.getSettingSchema },
    updateSetting: {
      summary: 'Update an appliance setting',
      description:
        'Changing system.internetStatusTestUrl requires a local network connection. Other settings retain their normal access rules.',
      input: settings.updateSettingSchema,
      errors: [403, 422],
    },
  },
  ZimController: {
    list: 'List installed ZIM books',
    listRemote: { summary: 'Search the remote ZIM catalog', input: zim.listRemoteZimValidator },
    listCatalogLanguages: 'List catalog languages',
    listCuratedCategories: 'List curated ZIM categories',
    downloadRemote: {
      summary: 'Queue a ZIM download',
      input: common.remoteDownloadWithMetadataValidator,
    },
    downloadCategoryTier: {
      summary: 'Download a ZIM category tier',
      input: common.downloadCategoryTierValidator,
    },
    getWikipediaState: 'Get the selected Wikipedia edition',
    selectWikipedia: {
      summary: 'Select a Wikipedia edition',
      input: common.selectWikipediaValidator,
    },
    listCustomLibraries: 'List custom ZIM libraries',
    addCustomLibrary: {
      summary: 'Add a custom ZIM library',
      input: zim.addCustomLibraryValidator,
      responses: { 201: json('Created library') },
    },
    removeCustomLibrary: {
      summary: 'Remove a custom ZIM library',
      input: zim.customLibraryIdValidator,
    },
    browseCustomLibrary: {
      summary: 'Browse a custom ZIM library',
      input: zim.browseCustomLibraryValidator,
    },
    delete: { summary: 'Delete a ZIM book', input: common.filenameParamValidator, errors: [404] },
  },
  BenchmarkController: {
    run: {
      summary: 'Run a benchmark',
      input: benchmark.runBenchmarkValidator,
      extraInput: { sync: boolean },
      responses: { 200: json('Completed synchronous benchmark'), 201: json('Queued benchmark') },
      errors: [409, 500],
    },
    runSystem: {
      summary: 'Queue a system benchmark',
      responses: { 201: json('Queued benchmark') },
      errors: [409],
    },
    runAI: {
      summary: 'Queue an AI benchmark',
      responses: { 201: json('Queued benchmark') },
      errors: [409],
    },
    results: 'List benchmark results',
    latest: 'Get the most recent benchmark result',
    show: { summary: 'Get a benchmark result by ID', errors: [404] },
    submit: {
      summary: 'Submit a benchmark result to the community repository',
      input: benchmark.submitBenchmarkValidator,
      extraInput: { anonymous: boolean },
      errors: [400, 429],
    },
    updateBuilderTag: {
      summary: 'Set the builder tag on a benchmark result',
      input: object({ benchmark_id: string, builder_tag: { type: ['string', 'null'] } }, [
        'benchmark_id',
      ]),
      errors: [400, 404],
    },
    comparison: 'Get community benchmark comparison data',
    status: 'Read the current benchmark status',
    settings: 'Read benchmark preferences',
    updateSettings: {
      summary: 'Save benchmark preferences',
      input: object({ allow_anonymous_submission: boolean }, []),
    },
  },
}
