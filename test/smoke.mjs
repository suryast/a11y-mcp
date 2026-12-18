// Smoke test: starts dist/index.js over stdio and calls the tools. It needs no web server.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const serverPath = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const html =
  '<!DOCTYPE html><html lang="en"><head><title>Test</title></head>' +
  '<body><main><h1>Test</h1><button></button><img src="a.png"><p>Some text</p></main></body></html>';

const client = new Client({ name: 'axe-mcp-smoke-test', version: '1.0.0' });
const transport = new StdioClientTransport({ command: process.execPath, args: [serverPath] });

const textOf = result => result.content.map(part => part.text ?? '').join('\n');

try {
  await client.connect(transport);

  const { tools } = await client.listTools();
  const names = tools.map(tool => tool.name).sort();
  assert.deepEqual(names, ['audit_html', 'audit_routes', 'audit_url', 'discover_routes', 'get_rules']);

  const result = await client.callTool({ name: 'audit_html', arguments: { html } });
  assert.notEqual(result.isError, true, textOf(result));
  const text = textOf(result);
  assert.match(text, /button-name/, 'audit_html must report button-name');
  assert.match(text, /image-alt/, 'audit_html must report image-alt');
  assert.doesNotMatch(text, /^Passes$/m, 'audit_html must not list passes by default');
  assert.ok(result.structuredContent.summary.passes > 0, 'the summary must still count passes');

  const withPasses = await client.callTool({ name: 'audit_html', arguments: { html, include_passes: true } });
  assert.match(textOf(withPasses), /^Passes$/m, 'include_passes must add the Passes section');

  console.log(`ok: ${names.length} tools; audit_html output ${text.length} characters (${textOf(withPasses).length} with passes)`);
} finally {
  await client.close();
}
