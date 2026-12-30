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

import { ServerConfig } from './types';

// Server settings below default to `undefined` when the corresponding
// environment variable is unset so that the config file can provide the
// default. When an environment variable IS set it takes precedence over the
// config file (see mergeConfigurations in ./index.ts), mirroring
// GIT_PROXY_COOKIE_SECRET.
const {
  GIT_PROXY_SERVER_PORT,
  GIT_PROXY_HTTPS_SERVER_PORT,
  GIT_PROXY_UI_HOST,
  GIT_PROXY_UI_PORT,
  GIT_PROXY_HTTPS_UI_PORT,
  GIT_PROXY_DEFAULT_HOST,
  GIT_PROXY_COOKIE_SECRET,
  GIT_PROXY_MONGO_CONNECTION_STRING,
  GIT_PROXY_POSTGRES_CONNECTION_STRING,
  GIT_PROXY_LDAP_PASSWORD,
  GIT_PROXY_OIDC_CLIENT_SECRET,
} = process.env;

export const serverConfig: ServerConfig = {
  GIT_PROXY_SERVER_PORT,
  GIT_PROXY_HTTPS_SERVER_PORT,
  GIT_PROXY_UI_HOST,
  GIT_PROXY_UI_PORT,
  GIT_PROXY_HTTPS_UI_PORT,
  GIT_PROXY_DEFAULT_HOST,
  GIT_PROXY_COOKIE_SECRET,
  GIT_PROXY_MONGO_CONNECTION_STRING,
  GIT_PROXY_POSTGRES_CONNECTION_STRING,
  GIT_PROXY_LDAP_PASSWORD,
  GIT_PROXY_OIDC_CLIENT_SECRET,
};
