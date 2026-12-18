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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express, { Express } from 'express';
import request from 'supertest';
import pushRouter from '../../../src/service/routes/push';
import * as db from '../../../src/db';
import * as config from '../../../src/config';
import { Action, RequestType } from '../../../src/proxy/actions';
import { ProxyEventRegistry } from '../../../src/eventHandlers/registry';
import {
  EventDispatcher,
  resetEventDispatcher,
  setEventDispatcher,
} from '../../../src/eventHandlers/dispatcher';

const newApp = (username?: string): Express => {
  const app = express();
  app.use(express.json());
  if (username) {
    app.use((req, _res, next) => {
      req.user = { username };
      next();
    });
  }
  app.use('/push', pushRouter);
  return app;
};

const decisions = [
  {
    route: 'authorise',
    phase: 'approved',
    body: { params: { attestation: [] } },
    review: { reviewer: 'reviewer' },
    persist: 'authorise',
  },
  {
    route: 'reject',
    phase: 'rejected',
    body: { reason: 'Changes need revision' },
    review: { reviewer: 'reviewer', reason: 'Changes need revision' },
    persist: 'reject',
  },
] as const;

describe('Push review events', () => {
  let push: Action;
  let approved: ReturnType<typeof vi.fn>;
  let rejected: ReturnType<typeof vi.fn>;
  let dispatcher: EventDispatcher;

  beforeEach(() => {
    push = new Action(
      'push-1',
      RequestType.PUSH,
      'POST',
      Date.now(),
      'https://github.com/finos/git-proxy.git',
    );
    push.user = 'pusher';
    push.userEmail = 'pusher@example.com';
    push.pusherVerified = true;
    approved = vi.fn();
    rejected = vi.fn();
    const registry = new ProxyEventRegistry();
    registry.onPush().onApproved(approved).onRejected(rejected);
    dispatcher = new EventDispatcher(registry);
    setEventDispatcher(dispatcher);

    vi.spyOn(db, 'getPush').mockResolvedValue(push);
    vi.spyOn(db, 'canUserApproveRejectPush').mockResolvedValue(true);
    vi.spyOn(db, 'getUsers').mockResolvedValue([
      {
        username: 'reviewer',
        email: 'reviewer@example.com',
        password: '',
        scmIdentities: {},
        displayName: 'Reviewer',
        admin: false,
      },
    ]);
    vi.spyOn(db, 'authorise').mockResolvedValue({ message: 'authorised push-1' });
    vi.spyOn(db, 'reject').mockResolvedValue({ message: 'reject push-1' });
    vi.spyOn(config, 'getAttestationConfig').mockReturnValue({ questions: [] });
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(async () => {
    await dispatcher.drain(100);
    resetEventDispatcher();
    vi.restoreAllMocks();
  });

  const expectNoDecision = () => {
    expect(approved).not.toHaveBeenCalled();
    expect(rejected).not.toHaveBeenCalled();
  };

  it.each(decisions)('emits $phase only after persistence succeeds', async (decision) => {
    let finishWrite!: (value: { message: string }) => void;
    vi.mocked(db[decision.persist]).mockReturnValue(
      new Promise((resolve) => {
        finishWrite = resolve;
      }),
    );
    const response = request(newApp('reviewer'))
      .post(`/push/push-1/${decision.route}`)
      .send(decision.body)
      .then((res) => res);

    await vi.waitFor(() => expect(db[decision.persist]).toHaveBeenCalledOnce());
    expectNoDecision();
    finishWrite({ message: 'saved' });
    expect((await response).status).toBe(200);
    await dispatcher.drain(100);

    const handler = decision.phase === 'approved' ? approved : rejected;
    const other = decision.phase === 'approved' ? rejected : approved;
    expect(handler).toHaveBeenCalledOnce();
    expect(other).not.toHaveBeenCalled();
    expect(handler.mock.calls[0][0]).toMatchObject({
      actionId: 'push-1',
      operation: 'push',
      phase: decision.phase,
      timestamp: expect.any(Number),
      repository: {
        url: push.url,
        project: 'finos',
        name: 'git-proxy.git',
      },
      user: { username: 'pusher', email: 'pusher@example.com' },
      review: decision.review,
    });
  });

  it.each(decisions)('does not emit $phase if persistence fails', async (decision) => {
    vi.mocked(db[decision.persist]).mockRejectedValue(new Error('Write failed'));
    const res = await request(newApp('reviewer'))
      .post(`/push/push-1/${decision.route}`)
      .send(decision.body);
    expect(res.status).toBe(500);
    expectNoDecision();
  });

  it.each(decisions)('does not emit $phase for an unauthenticated request', async (decision) => {
    const res = await request(newApp()).post(`/push/push-1/${decision.route}`).send(decision.body);
    expect(res.status).toBe(401);
    expect(db[decision.persist]).not.toHaveBeenCalled();
    expectNoDecision();
  });

  it.each(decisions)('does not emit $phase for an unauthorised reviewer', async (decision) => {
    vi.mocked(db.canUserApproveRejectPush).mockResolvedValue(false);
    const res = await request(newApp('reviewer'))
      .post(`/push/push-1/${decision.route}`)
      .send(decision.body);
    expect(res.status).toBe(403);
    expect(db[decision.persist]).not.toHaveBeenCalled();
    expectNoDecision();
  });

  it.each(decisions)('does not emit $phase for self-review', async (decision) => {
    vi.spyOn(db, 'findUser').mockResolvedValue(null);
    const res = await request(newApp('pusher'))
      .post(`/push/push-1/${decision.route}`)
      .send(decision.body);
    expect(res.status).toBe(403);
    expect(db[decision.persist]).not.toHaveBeenCalled();
    expectNoDecision();
  });

  it.each(decisions)('does not emit $phase for a missing push', async (decision) => {
    vi.mocked(db.getPush).mockResolvedValue(null);
    const res = await request(newApp('reviewer'))
      .post(`/push/push-1/${decision.route}`)
      .send(decision.body);
    expect(res.status).toBe(404);
    expect(db[decision.persist]).not.toHaveBeenCalled();
    expectNoDecision();
  });

  it('does not emit approved when attestation validation fails', async () => {
    vi.mocked(config.getAttestationConfig).mockReturnValue({
      questions: [{ label: 'Reviewed', tooltip: { text: 'Check the changes' } }],
    });
    const res = await request(newApp('reviewer'))
      .post('/push/push-1/authorise')
      .send({ params: { attestation: [] } });
    expect(res.status).toBe(400);
    expectNoDecision();
  });

  it('does not emit approved for an unverified pusher', async () => {
    push.pusherVerified = false;
    const res = await request(newApp('reviewer'))
      .post('/push/push-1/authorise')
      .send({ params: { attestation: [] } });
    expect(res.status).toBe(409);
    expect(db.authorise).not.toHaveBeenCalled();
    expectNoDecision();
  });

  it('does not emit rejected when the rejection reason is missing', async () => {
    const res = await request(newApp('reviewer')).post('/push/push-1/reject').send({ reason: '' });
    expect(res.status).toBe(400);
    expectNoDecision();
  });

  it.each(decisions)('keeps a successful $phase response when observers fail', async (decision) => {
    const registry = new ProxyEventRegistry();
    const observer = () => {
      throw new Error('Notification unavailable');
    };
    const asyncObserver = async () => {
      throw new Error('Async notification unavailable');
    };
    registry.onPush().onApproved(observer).onApproved(asyncObserver);
    registry.onPush().onRejected(observer).onRejected(asyncObserver);
    dispatcher = new EventDispatcher(registry);
    setEventDispatcher(dispatcher);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await request(newApp('reviewer'))
      .post(`/push/push-1/${decision.route}`)
      .send(decision.body);
    await dispatcher.drain(100);
    expect(res.status).toBe(200);
    expect(db[decision.persist]).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledTimes(2);
  });
});
