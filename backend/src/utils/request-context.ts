import { AsyncLocalStorage } from 'async_hooks';

export interface RequestContext {
  requestId: string;
  traceId?: string;
  spanId?: string;
  tenantId?: string;
  userId?: string;
  incidentId?: string;
  investigationId?: string;
  conversationId?: string;
}

const requestContextStorage = new AsyncLocalStorage<RequestContext>();

export function runWithRequestContext<T>(
  contextOrRequestId: string | RequestContext,
  fn: () => T,
): T {
  const context: RequestContext =
    typeof contextOrRequestId === 'string'
      ? { requestId: contextOrRequestId }
      : contextOrRequestId;
  return requestContextStorage.run(context, fn);
}

export function getRequestContext(): RequestContext | undefined {
  return requestContextStorage.getStore();
}

export function setIncidentContext(incidentId: string): void {
  const store = requestContextStorage.getStore();
  if (store) {
    store.incidentId = incidentId;
  }
}

export function setInvestigationContext(investigationId: string): void {
  const store = requestContextStorage.getStore();
  if (store) {
    store.investigationId = investigationId;
  }
}

export function setConversationContext(conversationId: string): void {
  const store = requestContextStorage.getStore();
  if (store) {
    store.conversationId = conversationId;
  }
}

export function setTraceContext(traceId: string, spanId: string): void {
  const store = requestContextStorage.getStore();
  if (store) {
    store.traceId = traceId;
    store.spanId = spanId;
  }
}

export function setIdentityContext(tenantId?: string, userId?: string): void {
  const store = requestContextStorage.getStore();
  if (store) {
    if (tenantId) store.tenantId = tenantId;
    if (userId) store.userId = userId;
  }
}
