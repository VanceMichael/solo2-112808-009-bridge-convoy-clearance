import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

import { loadSourceData } from './data.mjs';
import { ClearanceService } from './service.mjs';

/**
 * 演练用 HTTP 接口。签发席、手持终端和运输公司共用同一份内存状态；
 * 真正部署时应按调用者身份分别鉴权，这里以请求体中的署名区分。
 */

function json(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

async function readJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const ROUTES = [
  ['GET', /^\/health$/, (_params, _body, service) => ({
    data: 'ok',
    permits: [...service.permits.values()].length,
    applications: [...service.applications.values()].length
  })],
  ['POST', /^\/applications$/, (params, body, service) => service.submitApplication(body)],
  ['GET', /^\/applications\/([^/]+)$/, (params, body, service) => {
    const application = service.applications.get(params[0]);
    if (!application) return { ok: false, error: `申请 ${params[0]} 不存在` };
    return { ok: true, application: service.applicationView(application) };
  }],
  ['POST', /^\/applications\/([^/]+)\/issue$/, (params, body, service) => service.issuePermit(params[0], body)],
  ['POST', /^\/applications\/([^/]+)\/reroute$/, (params, body, service) => service.proposeReroute(params[0], body)],
  ['POST', /^\/applications\/([^/]+)\/split$/, (params, body, service) => service.proposeSplit(params[0], body.groups, body)],
  ['POST', /^\/proposals\/([^/]+)\/accept$/, (params, body, service) => service.acceptProposal(params[0], body)],
  ['GET', /^\/permits\/([^/]+)$/, (params, body, service) => {
    const permit = service.permits.get(params[0]);
    if (!permit) return { ok: false, error: `许可 ${params[0]} 不存在` };
    return { ok: true, permit: service.permitView(permit) };
  }],
  ['GET', /^\/permits\/([^/]+)\/continuation$/, (params, body, service) => service.continuation(params[0], { at: body.at ?? null })],
  ['POST', /^\/permits\/([^/]+)\/release$/, (params, body, service) => service.releaseReservation(params[0], body)],
  ['POST', /^\/permits\/([^/]+)\/detached$/, (params, body, service) => service.proposeDetached(params[0], body.vehicle, body)],
  ['POST', /^\/checkpoints$/, (params, body, service) => service.recordCheckpoint(body)],
  ['POST', /^\/broadcasts$/, (params, body, service) => service.postBroadcast(body)],
  ['POST', /^\/changes$/, (params, body, service) => service.announceChange(body)],
  ['POST', /^\/windows$/, (params, body, service) => service.publishWindow(body)],
  ['PATCH', /^\/windows\/([^/]+)$/, (params, body, service) => service.updateWindow(params[0], body, body)],
  ['GET', /^\/desk$/, (params, body, service) => service.signingDesk()],
  ['GET', /^\/terminals\/([^/]+)\/queue$/, (params, body, service) => service.terminalQueue(params[0])],
  ['GET', /^\/terminals\/([^/]+)\/handover$/, (params, body, service) => service.handover(params[0])],
  ['GET', /^\/transport\/([^/]+)$/, (params, body, service) => service.transportView(params[0])],
  ['GET', /^\/audit$/, (params, body, service) => service.auditTrail()]
];

export async function makeServer(options = {}) {
  const data = options.data ?? await loadSourceData();
  const seedFacts = options.seedFacts ?? true;
  const service = options.service ?? new ClearanceService({ data, seedFacts, now: options.now });

  return createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://localhost');
      for (const [method, pattern, handler] of ROUTES) {
        if (request.method !== method) continue;
        const match = pattern.exec(url.pathname);
        if (!match) continue;
        const body = method === 'GET' ? Object.fromEntries(url.searchParams) : await readJson(request);
        const result = handler(match.slice(1), body, service);
        const status = result?.ok === false ? 400 : 200;
        json(response, status, result);
        return;
      }
      const known = ROUTES.some(([, pattern]) => pattern.test(url.pathname));
      json(response, known ? 405 : 404, { ok: false, error: known ? '方法不允许' : '未登记的接口' });
    } catch (error) {
      json(response, 500, { ok: false, error: error.message });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 8050);
  const server = await makeServer({ seedFacts: process.env.SEED_FACTS !== '0' });
  server.listen(port, '127.0.0.1', () => {
    console.log(`通行办理服务已启动 http://127.0.0.1:${server.address().port}/desk`);
  });
}
