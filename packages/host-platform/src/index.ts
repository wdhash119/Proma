export type {
  ExternalOpener,
  HostEventListener,
  HostEventSink,
  HostKind,
  HostPlatform,
  HostRuntimeInfo,
  NotificationPayload,
  NotificationService,
  PowerService,
  RuntimeLaunchOptions,
  RuntimeMessageEndpoint,
  RuntimeProcessLauncher,
  SecretScheme,
  SecretStore,
  SleepBlockerType,
  SpawnedRuntimeProcess,
  StreamClientHandle,
} from './types'

export {
  configureHostPlatform,
  getHostPlatform,
  registerHostPlatformFallback,
  resetHostPlatformForTests,
  tryGetHostPlatform,
} from './registry'

export {
  createInMemoryEventSink,
  createNodeExternalOpener,
  createNodeHostPlatform,
  createNodeRuntimeProcessLauncher,
  createNoopNotificationService,
  createNoopPowerService,
  createUnavailableSecretStore,
  type CreateNodeHostPlatformOptions,
} from './node-host-platform'

export {
  createPlatformMasterKeyProvider,
  getDpapiKeyFilePath,
  getMasterKeyFilePath,
  type MasterKeyCommandOptions,
  type MasterKeyCommandResult,
  type MasterKeyCommandRunner,
  type PlatformMasterKeyProviderOptions,
} from './master-key-provider'

export {
  PROMA_ENC_V2_PREFIX,
  createFileMasterKeyProvider,
  createSecretCodec,
  decryptPromaEncV2,
  encryptPromaEncV2,
  isPromaEncV2,
  type MasterKeyProvider,
  type SecretCodecOptions,
  type SecretDecodeResult,
} from './secret-codec'
