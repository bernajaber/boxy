import {isDeepStrictEqual} from 'node:util';

import {
  type CacheableRequestOptions,
  Client,
  type ClientOptions,
  isJSONRPCRequest,
  type ListToolsRequest,
  type ListToolsResult,
  ProtocolErrorCode,
  StreamableHTTPClientTransport,
  type Tool,
} from '@modelcontextprotocol/client';
import {AjvJsonSchemaValidator} from '@modelcontextprotocol/client/validators/ajv';

export const UNANSWERED =
  'The connection dropped before the answer arrived. The call may have run, so check before trying it again.';

/** Fails a tool call whose answer stream ended for good without an answer; the SDK leaves it waiting for its timeout. */
export class HttpTransport extends StreamableHTTPClientTransport {
  override send(
    ...[message, options]: Parameters<StreamableHTTPClientTransport['send']>
  ): Promise<void> {
    if (!isJSONRPCRequest(message) || message.method !== 'tools/call')
      return super.send(message, options);

    return super.send(message, {
      ...options,
      // The stream ends after an answer too; the SDK then has no use for this one.
      onRequestStreamEnd: () =>
        this.onmessage?.({
          jsonrpc: '2.0',
          id: message.id,
          error: {code: ProtocolErrorCode.InternalError, message: UNANSWERED},
        }),
    });
  }
}

/**
 * Keeps tool list reference identity across unchanged refreshes and resets AJV's
 * `$id`-keyed validator cache whenever a server updates its tool schemas.
 */
export class ToolClient extends Client {
  private tools: Tool[] = [];
  private validator = new AjvJsonSchemaValidator();

  constructor(options?: ClientOptions) {
    super(
      {name: 'n8n-werk', version: '0.1.0'},
      {
        ...options,
        jsonSchemaValidator: {
          getValidator: schema => this.validator.getValidator(schema),
        },
      },
    );
  }

  override async listTools(
    params?: ListToolsRequest['params'],
    options?: CacheableRequestOptions,
  ): Promise<ListToolsResult> {
    const result = await super.listTools(params, options);
    if (params?.cursor !== undefined) return result;

    // Ajv caches compiled schemas by $id. Reset the validator when tools change so updated $id schemas recompile.
    if (!isDeepStrictEqual(result.tools, this.tools)) {
      this.validator = new AjvJsonSchemaValidator();
      this.tools = result.tools;
    }

    return {...result, tools: this.tools};
  }
}
