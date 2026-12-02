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

import express, { Request, Response } from 'express';
import * as config from '../../config';
import { getProviders } from '../../proxy/processors/push-action/tokenIdentity';

const router = express.Router();

router.get('/attestation', (_req: Request, res: Response) => {
  res.send(config.getAttestationConfig());
});

router.get('/urlShortener', (_req: Request, res: Response) => {
  res.send(config.getURLShortener());
});

router.get('/contactEmail', (_req: Request, res: Response) => {
  res.send(config.getContactEmail());
});

router.get('/uiRouteAuth', (_req: Request, res: Response) => {
  res.send(config.getUIRouteAuth());
});

router.get('/scmProviders', (_req: Request, res: Response) => {
  res.send(getProviders().map(({ name, type, host }) => ({ name, type, host })));
});

router.get('/linkedAccounts', (_req: Request, res: Response) => {
  res.send(config.getLinkedAccounts());
});

router.get('/ssh', (_req: Request, res: Response) => {
  res.send(config.getSSHConfig());
});

export default router;
