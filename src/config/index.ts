/**
 * Copyright 2026 GitProxy Contributors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *   http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { existsSync, readFileSync } from 'fs';

import defaultSettings from '../../proxy.config.json';
import { GitProxyConfig, Convert, SCMProvider, AdConfig, OidcConfig } from './generated/config';
import { ConfigLoader } from './ConfigLoader';
import { Configuration } from './types';
import { serverConfig } from './env';
import { getConfigFile } from './file';
import { GIGABYTE, MEGABYTE } from '../constants';
import { validateConfig } from './validators';
import { getDeprecatedConfigWarnings } from './deprecatedFields';
import { handleErrorAndLog, handleErrorAndThrow } from '../utils/errors';

export { setConfigFile, getConfigFile, validate } from './file';

// Deprecated compatibility fields are still optional because the defaults do not set them.
type OptionalTopLevelConfigKey = 'proxyUrl' | 'sslCertPemPath' | 'sslKeyPemPath';
type RequiredTopLevelConfigKey = Exclude<keyof GitProxyConfig, OptionalTopLevelConfigKey>;

export type FullGitProxyConfig = Required<Omit<GitProxyConfig, OptionalTopLevelConfigKey>> &
  Pick<GitProxyConfig, OptionalTopLevelConfigKey>;

const REQUIRED_TOP_LEVEL_CONFIG_KEYS = [
  'api',
  'apiAuthentication',
  'attestationConfig',
  'authentication',
  'authorisedList',
  'cache',
  'commitConfig',
  'configurationSources',
  'contactEmail',
  'cookieSecret',
  'csrfProtection',
  'domains',
  'eventHandlers',
  'httpsServerPort',
  'httpsUiPort',
  'limits',
  'linkedAccounts',
  'plugins',
  'privateOrganizations',
  'rateLimit',
  'scmProviders',
  'serverPort',
  'sessionMaxAgeHours',
  'sidebandProgress',
  'sink',
  'ssh',
  'tempPassword',
  'tls',
  'uiHost',
  'uiPort',
  'uiRouteAuth',
  'upstreamProxy',
  'urlShortener',
] as const satisfies readonly RequiredTopLevelConfigKey[];

type MissingRequiredTopLevelConfigKeys = Exclude<
  RequiredTopLevelConfigKey,
  (typeof REQUIRED_TOP_LEVEL_CONFIG_KEYS)[number]
>;
type AssertNever<T extends never> = T;
type _RequiredTopLevelConfigKeysAreExhaustive = AssertNever<MissingRequiredTopLevelConfigKeys>;

export function assertHasRequiredTopLevelConfig(
  config: GitProxyConfig,
): asserts config is FullGitProxyConfig {
  const missingKeys = REQUIRED_TOP_LEVEL_CONFIG_KEYS.filter((key) => config[key] === undefined);

  if (missingKeys.length > 0) {
    throw new Error(`Missing required top-level configuration values: ${missingKeys.join(', ')}`);
  }
}

// Cache for current configuration
let _currentConfig: FullGitProxyConfig | null = null;
let _configLoader: ConfigLoader | null = null;

// Function to invalidate cache - useful for testing
export const invalidateCache = () => {
  _currentConfig = null;
};

// Compatibility function for old initUserConfig behavior
export const initUserConfig = () => {
  invalidateCache();
  loadFullConfiguration(); // Force immediate reload
};

// Function to clean undefined values from an object
function cleanUndefinedValues(obj: any): any {
  if (obj === null || obj === undefined) return obj;
  if (typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(cleanUndefinedValues);

  const cleaned: any = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      cleaned[key] = cleanUndefinedValues(value);
    }
  }
  return cleaned;
}

/**
 * Resolve a numeric server setting, giving precedence to the environment
 * variable (when set) over the user config file and then the default config,
 * mirroring the handling of GIT_PROXY_COOKIE_SECRET.
 */
function resolveServerPort(
  envValue: string | undefined,
  userValue: number | undefined,
  defaultValue: number | undefined,
): number | undefined {
  if (envValue !== undefined) {
    return Number(envValue);
  }
  return userValue ?? defaultValue;
}

/**
 * Load and merge default + user configuration with QuickType validation
 * @return {FullGitProxyConfig} The merged and validated configuration
 */
function loadFullConfiguration(): FullGitProxyConfig {
  if (_currentConfig) {
    return _currentConfig;
  }

  const rawDefaultConfig = Convert.toGitProxyConfig(JSON.stringify(defaultSettings));

  // Clean undefined values from defaultConfig
  const defaultConfig = cleanUndefinedValues(rawDefaultConfig);

  let userSettings: Partial<GitProxyConfig> = {};
  const userConfigFile = process.env.CONFIG_FILE || getConfigFile();

  if (existsSync(userConfigFile)) {
    try {
      const userConfigContent = readFileSync(userConfigFile, 'utf-8');
      // Parse as JSON first, then clean undefined values
      // Don't use QuickType validation for partial configurations
      const rawUserConfig = JSON.parse(userConfigContent);
      userSettings = cleanUndefinedValues(rawUserConfig);
    } catch (error: unknown) {
      handleErrorAndThrow(error, `Error loading user config from ${userConfigFile}`);
    }
  }

  for (const message of getDeprecatedConfigWarnings(userSettings)) {
    console.warn(message);
  }

  _currentConfig = mergeConfigurations(defaultConfig, userSettings);

  if (!validateConfig(_currentConfig)) {
    console.error(
      'Invalid configuration: Please check your configuration file and restart GitProxy.',
    );
    throw new Error(
      'Invalid configuration: Please check your configuration file and restart GitProxy.',
    );
  }

  return _currentConfig;
}

/**
 * Merge configurations with environment variable overrides
 * @param {GitProxyConfig} defaultConfig - The default configuration
 * @param {Partial<GitProxyConfig>} userSettings - User-provided configuration overrides
 * @return {FullGitProxyConfig} The merged configuration
 */
function mergeConfigurations(
  defaultConfig: GitProxyConfig,
  userSettings: Partial<GitProxyConfig>,
): FullGitProxyConfig {
  // Special handling for TLS configuration when legacy fields are used
  let tlsConfig = userSettings.tls || defaultConfig.tls;

  // If user doesn't specify tls but has legacy SSL fields, use only legacy fallback
  if (!userSettings.tls && (userSettings.sslKeyPemPath || userSettings.sslCertPemPath)) {
    tlsConfig = {
      enabled: defaultConfig.tls?.enabled || false,
      // Use empty strings so legacy fallback works
      key: '',
      cert: '',
    };
  }

  const config = {
    ...defaultConfig,
    ...userSettings,
    // Deep merge for specific objects
    api: userSettings.api ? cleanUndefinedValues(userSettings.api) : defaultConfig.api,
    domains: { ...defaultConfig.domains, ...userSettings.domains },
    limits:
      defaultConfig.limits || userSettings.limits
        ? { ...(defaultConfig.limits ?? {}), ...(userSettings.limits ?? {}) }
        : undefined,
    commitConfig: { ...defaultConfig.commitConfig, ...userSettings.commitConfig },
    linkedAccounts: { ...defaultConfig.linkedAccounts, ...userSettings.linkedAccounts },
    attestationConfig: { ...defaultConfig.attestationConfig, ...userSettings.attestationConfig },
    rateLimit: userSettings.rateLimit || defaultConfig.rateLimit,
    cache: userSettings.cache
      ? { ...defaultConfig.cache, ...userSettings.cache }
      : defaultConfig.cache,
    tls: tlsConfig,
    tempPassword: { ...defaultConfig.tempPassword, ...userSettings.tempPassword },
    ssh: {
      ...defaultConfig.ssh,
      ...userSettings.ssh,
      // Ensure enabled is always a boolean
      enabled: userSettings.ssh?.enabled ?? defaultConfig.ssh?.enabled ?? false,
    },
    // Preserve legacy SSL fields
    sslKeyPemPath: userSettings.sslKeyPemPath || defaultConfig.sslKeyPemPath,
    sslCertPemPath: userSettings.sslCertPemPath || defaultConfig.sslCertPemPath,
    // Environment variable overrides
    cookieSecret:
      serverConfig.GIT_PROXY_COOKIE_SECRET ||
      userSettings.cookieSecret ||
      defaultConfig.cookieSecret,
    // Server settings: environment variable takes precedence over the config file.
    serverPort: resolveServerPort(
      serverConfig.GIT_PROXY_SERVER_PORT,
      userSettings.serverPort,
      defaultConfig.serverPort,
    ),
    httpsServerPort: resolveServerPort(
      serverConfig.GIT_PROXY_HTTPS_SERVER_PORT,
      userSettings.httpsServerPort,
      defaultConfig.httpsServerPort,
    ),
    uiHost: serverConfig.GIT_PROXY_UI_HOST || userSettings.uiHost || defaultConfig.uiHost,
    uiPort: resolveServerPort(
      serverConfig.GIT_PROXY_UI_PORT,
      userSettings.uiPort,
      defaultConfig.uiPort,
    ),
    httpsUiPort: resolveServerPort(
      serverConfig.GIT_PROXY_HTTPS_UI_PORT,
      userSettings.httpsUiPort,
      defaultConfig.httpsUiPort,
    ),
  };

  assertHasRequiredTopLevelConfig(config);
  return config;
}

// Get configured proxy URL
export const getProxyUrl = (): string | undefined => {
  const config = loadFullConfiguration();
  return config.proxyUrl;
};

/**
 * Redacts the userinfo (credentials) from a proxy URL for safe logging.
 * e.g. http://user:pass@proxy.corp.local:8080 → http://<redacted>@proxy.corp.local:8080
 *
 * WARNING: proxyUrl may contain plaintext credentials in the userinfo portion.
 * Never log a raw proxy URL — always pass it through this helper first.
 */
export const redactProxyUrl = (url: string): string => {
  return url.replace(/^(https?:\/\/)[^@]+@/, '$1<redacted>@');
};

// Get upstream proxy configuration
export const getUpstreamProxyConfig = () => {
  const config = loadFullConfiguration();
  return config.upstreamProxy || {};
};

// Gets a list of authorised repositories
export const getAuthorisedList = () => {
  const config = loadFullConfiguration();
  return config.authorisedList;
};

// Get the UI/service HTTP port
export const getUIPort = (): number => {
  return loadFullConfiguration().uiPort;
};

// Get the proxy HTTP server port
export const getServerPort = (): number => {
  return loadFullConfiguration().serverPort;
};

// Get the proxy HTTPS server port
export const getHttpsServerPort = (): number => {
  return loadFullConfiguration().httpsServerPort;
};

// Get the UI host
export const getUIHost = (): string => {
  return loadFullConfiguration().uiHost;
};

// Get the UI/service HTTPS port
export const getHttpsUIPort = (): number => {
  return loadFullConfiguration().httpsUiPort;
};

// Gets a list of authorised repositories
export const getTempPasswordConfig = () => {
  const config = loadFullConfiguration();
  return config.tempPassword;
};

// Gets the configured data sink, defaults to filesystem
export const getDatabase = () => {
  const config = loadFullConfiguration();
  const databases = config.sink;

  for (const db of databases) {
    if (db.enabled) {
      if (db.type === 'mongo') {
        const connectionString =
          serverConfig.GIT_PROXY_MONGO_CONNECTION_STRING || db.connectionString;
        if (!connectionString) {
          throw new Error(
            'MongoDB connection string is required: set GIT_PROXY_MONGO_CONNECTION_STRING or sink.connectionString',
          );
        }
        return { ...db, connectionString };
      }
      // The postgres connection string follows the same precedence as GitProxy's
      // other environment variable overrides: env var, then user config, then the
      // default config. The default config ships a connectionString, so a
      // fallback-only env var would never apply.
      if (db.type === 'postgres' && serverConfig.GIT_PROXY_POSTGRES_CONNECTION_STRING) {
        db.connectionString = serverConfig.GIT_PROXY_POSTGRES_CONNECTION_STRING;
      }
      return db;
    }
  }

  throw Error('No database configured!');
};

/**
 * Get the list of enabled authentication methods
 *
 * At least one authentication method must be enabled.
 * @return List of enabled authentication methods
 */
export const getAuthMethods = () => {
  const config = loadFullConfiguration();
  const authSources = config.authentication;

  const enabledAuthMethods = authSources.filter((auth) => auth.enabled);

  if (enabledAuthMethods.length === 0) {
    throw new Error('No authentication method enabled');
  }

  return enabledAuthMethods;
};

/**
 * Get the list of enabled authentication methods for API endpoints
 *
 * If no API authentication methods are enabled, all endpoints are public.
 * @return List of enabled authentication methods
 */
export const getAPIAuthMethods = () => {
  const config = loadFullConfiguration();
  const apiAuthSources = config.apiAuthentication;

  return apiAuthSources.filter((auth: { enabled: any }) => auth.enabled);
};

// Gets the configured authentication method, defaults to local (backward compatibility)
export const getAuthentication = () => {
  const authMethods = getAuthMethods();
  return authMethods[0]; // Return first enabled method for backward compatibility
};

/**
 * Resolve the Active Directory bind password.
 *
 * A non-empty GIT_PROXY_LDAP_PASSWORD environment variable takes precedence over
 * the config file value, allowing the secret to be injected at runtime from a
 * secret store and kept out of the config file. The schema no longer requires the
 * config field, so an enabled Active Directory method must supply the password
 * from one of the two sources; otherwise this throws.
 * @param {AdConfig} adConfig The Active Directory configuration
 * @return {string} The resolved, non-empty password
 */
export const getADPassword = (adConfig: AdConfig): string => {
  const password = serverConfig.GIT_PROXY_LDAP_PASSWORD || adConfig.password;
  if (!password) {
    throw new Error(
      'Active Directory password is required: set the GIT_PROXY_LDAP_PASSWORD environment variable or authentication adConfig.password',
    );
  }
  return password;
};

/**
 * Resolve the OIDC client secret.
 *
 * A non-empty GIT_PROXY_OIDC_CLIENT_SECRET environment variable takes precedence
 * over the config file value, allowing the secret to be injected at runtime from a
 * secret store and kept out of the config file. The schema no longer requires the
 * config field, so an enabled OIDC method must supply the client secret from one of
 * the two sources; otherwise this throws.
 * @param {OidcConfig} oidcConfig The OIDC configuration
 * @return {string} The resolved, non-empty client secret
 */
export const getOIDCClientSecret = (oidcConfig: OidcConfig): string => {
  const clientSecret = serverConfig.GIT_PROXY_OIDC_CLIENT_SECRET || oidcConfig.clientSecret;
  if (!clientSecret) {
    throw new Error(
      'OIDC client secret is required: set the GIT_PROXY_OIDC_CLIENT_SECRET environment variable or authentication oidcConfig.clientSecret',
    );
  }
  return clientSecret;
};

// Log configuration to console
export const logConfiguration = () => {
  console.log(`authorisedList = ${JSON.stringify(getAuthorisedList())}`);
  console.log(`data sink = ${JSON.stringify(getDatabase())}`);
  console.log(`authentication = ${JSON.stringify(getAuthMethods())}`);
  console.log(`rateLimit = ${JSON.stringify(getRateLimit())}`);
  console.log(`cache = ${JSON.stringify(getCacheConfig())}`);
};

export const getAPIs = () => {
  const config = loadFullConfiguration();
  return config.api;
};

export const getCookieSecret = (): string => {
  const config = loadFullConfiguration();

  if (!config.cookieSecret) {
    throw new Error('cookieSecret is not set!');
  }

  return config.cookieSecret;
};

export const getSessionMaxAgeHours = (): number => {
  const config = loadFullConfiguration();
  return config.sessionMaxAgeHours;
};

// Get commit related configuration
export const getCommitConfig = () => {
  const config = loadFullConfiguration();
  return config.commitConfig;
};

// Get attestation related configuration
export const getAttestationConfig = () => {
  const config = loadFullConfiguration();
  return config.attestationConfig;
};

// Get private organizations related configuration
export const getPrivateOrganizations = () => {
  const config = loadFullConfiguration();
  return config.privateOrganizations;
};

// Get URL shortener
export const getURLShortener = (): string | undefined => {
  const config = loadFullConfiguration();
  return config.urlShortener;
};

// Get contact e-mail address
export const getContactEmail = (): string | undefined => {
  const config = loadFullConfiguration();
  return config.contactEmail;
};

// Get CSRF protection flag
export const getCSRFProtection = (): boolean | undefined => {
  const config = loadFullConfiguration();
  return config.csrfProtection;
};

// Get loadable push plugins
export const getPlugins = () => {
  const config = loadFullConfiguration();
  return config.plugins;
};

// Get loadable event handler modules (observe push/pull lifecycle events)
export const getEventHandlers = (): string[] => {
  const config = loadFullConfiguration();
  return config.eventHandlers || [];
};

export const getTLSKeyPemPath = (): string | undefined => {
  const config = loadFullConfiguration();
  return config.tls?.key && config.tls.key !== '' ? config.tls.key : config.sslKeyPemPath;
};

export const getTLSCertPemPath = (): string | undefined => {
  const config = loadFullConfiguration();
  return config.tls?.cert && config.tls.cert !== '' ? config.tls.cert : config.sslCertPemPath;
};

export const getTLSEnabled = (): boolean => {
  const config = loadFullConfiguration();
  return config.tls?.enabled || false;
};

export const getDomains = () => {
  const config = loadFullConfiguration();
  return config.domains;
};

export const getUIRouteAuth = () => {
  const config = loadFullConfiguration();
  return config.uiRouteAuth;
};

export const getRateLimit = () => {
  const config = loadFullConfiguration();
  return config.rateLimit;
};

export const getCacheConfig = () => {
  const config = loadFullConfiguration();
  return config.cache;
};

/**
 * Whether the bare repository cache is enabled. When disabled (the default),
 * each push clones directly from the remote.
 * @return {boolean} true when the cache should be used
 */
export const isCacheEnabled = (): boolean => {
  return getCacheConfig()?.enabled === true;
};

const resolveLimit = (configuredValue: number | undefined, fallback: number): number => {
  if (
    typeof configuredValue === 'number' &&
    Number.isFinite(configuredValue) &&
    configuredValue > 0
  ) {
    return configuredValue;
  }

  return fallback;
};

export const getMaxPackSizeBytes = (): number => {
  const config = loadFullConfiguration();
  return resolveLimit(config.limits?.maxPackSizeBytes, 1 * GIGABYTE);
};

export const getMaxDecompressedPackSizeBytes = (): number => {
  const config = loadFullConfiguration();
  return resolveLimit(config.limits?.maxDecompressedPackSizeBytes, 128 * MEGABYTE);
};

export const getMaxDecompressedObjectSizeBytes = (): number => {
  const config = loadFullConfiguration();
  return resolveLimit(config.limits?.maxDecompressedObjectSizeBytes, 64 * MEGABYTE);
};

export const getMaxPackExpansionRatio = (): number => {
  const config = loadFullConfiguration();
  return resolveLimit(config.limits?.maxPackExpansionRatio, 100);
};

export const getMaxPackObjects = (): number => {
  const config = loadFullConfiguration();
  return resolveLimit(config.limits?.maxPackObjects, 100_000);
};

/**
 * SCM providers the proxy may ask to identify a pusher from the credential that
 * accompanied the push. A user-supplied list replaces the built-in defaults.
 * @return {SCMProvider[]} configured providers
 */
export const getScmProviders = (): SCMProvider[] => {
  const config = loadFullConfiguration();
  return config.scmProviders ?? [];
};

/**
 * How users link SCM accounts. With `multiplePerProvider` off (the default) a
 * user holds at most one account per provider and linking another replaces it.
 * @return {{ multiplePerProvider: boolean }} the linked-account settings
 */
export const getLinkedAccounts = (): { multiplePerProvider: boolean } => {
  const config = loadFullConfiguration();
  return { multiplePerProvider: config.linkedAccounts?.multiplePerProvider === true };
};

/**
 * Whether per-step validation progress should be streamed to the git client's
 * terminal during a push using git sideband channel 2.
 * @return {boolean} true when sideband progress streaming is enabled
 */
export const getSidebandProgressEnabled = (): boolean => {
  const config = loadFullConfiguration();
  return config.sidebandProgress ?? true;
};

export const getSSHConfig = () => {
  const defaultHostKey = {
    privateKeyPath: '.ssh/proxy_host_key',
    publicKeyPath: '.ssh/proxy_host_key.pub',
  };

  const config = loadFullConfiguration();
  const sshConfig = config.ssh || { enabled: false };

  if (sshConfig.enabled && !sshConfig.hostKey) {
    sshConfig.hostKey = defaultHostKey;
  }

  return sshConfig;
};

// Function to handle configuration updates
const handleConfigUpdate = async (newConfig: Configuration) => {
  console.log('Configuration updated from external source');
  try {
    // 1. Validate new configuration using QuickType
    const validatedConfig = Convert.toGitProxyConfig(JSON.stringify(newConfig));

    // 2. Get proxy module dynamically to avoid circular dependency
    const proxy = (await import('../proxy/index.js')) as any;

    // 3. Stop existing services
    await proxy.stop();

    // 4. Update config
    assertHasRequiredTopLevelConfig(validatedConfig);
    _currentConfig = validatedConfig;

    // 5. Restart services with new config
    await proxy.start();

    console.log('Services restarted with new configuration');
  } catch (error: unknown) {
    handleErrorAndLog(error, 'Failed to apply new configuration');
    // Attempt to restart with previous config
    try {
      const proxy = (await import('../proxy/index.js')) as any;
      await proxy.start();
    } catch (startError: unknown) {
      handleErrorAndLog(startError, 'Failed to restart services');
    }
  }
};

// Initialize config loader
function initializeConfigLoader() {
  const config = loadFullConfiguration();
  _configLoader = new ConfigLoader(config);

  // Handle configuration updates
  _configLoader.on('configurationChanged', handleConfigUpdate);

  _configLoader.on('configurationError', (error: Error) => {
    console.error('Error loading external configuration:', error);
  });

  // Start the config loader if external sources are enabled
  _configLoader.start().catch((error: Error) => {
    console.error('Failed to start configuration loader:', error);
  });
}

// Force reload of configuration
export const reloadConfiguration = async () => {
  _currentConfig = null;
  if (_configLoader) {
    await _configLoader.reloadConfiguration();
  }
  loadFullConfiguration();
};

// Initialize configuration on module load
try {
  initializeConfigLoader();
  console.log('Configuration loaded successfully');
} catch (error: unknown) {
  handleErrorAndThrow(error, 'Failed to load configuration');
  throw error;
}
