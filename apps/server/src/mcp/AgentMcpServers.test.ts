import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as AgentMcpServers from "./AgentMcpServers.ts";
import { parseClaudeJson, parseCodexToml } from "./AgentMcpServers.ts";
import { expandEnvironmentReferences } from "./mcpEnvironmentReferences.ts";
import * as McpServerIcons from "./McpServerIcons.ts";

it("brings references along and leaves written secrets for the user", () => {
  const [server] = parseClaudeJson(
    JSON.stringify({
      mcpServers: {
        tracker: {
          type: "http",
          url: "https://tracker.example/mcp",
          headers: {
            Authorization: "Bearer sk-live-123",
            "X-Team": "${TEAM_ID}",
            "X-Key": "${KEY:-sk-live-456}",
          },
        },
      },
    }),
  );
  assert.deepStrictEqual(server?.transport, {
    type: "http",
    url: "https://tracker.example/mcp",
    headers: [
      { name: "Authorization", value: "", sensitive: true },
      { name: "X-Team", value: "${TEAM_ID}", sensitive: false },
      { name: "X-Key", value: "", sensitive: true },
    ],
  });
  assert.deepStrictEqual(server?.valuesToEnter, ["Authorization header", "X-Key header"]);
});

it("reads Codex's passed-through variables and bearer token as references", () => {
  const servers = parseCodexToml(`
[mcp_servers.notes]
command = "notes-mcp"
args = ["--stdio"]
env_vars = ["NOTES_HOME", "NOTES_TEAM"]
cwd = "/srv"

[mcp_servers.notes.env]
NOTES_TEAM = "\${TEAM}"

[mcp_servers.tracker]
url = "https://tracker.example/mcp"
bearer_token_env_var = "TRACKER_TOKEN"
enabled = false
`);
  assert.deepStrictEqual(
    servers.map(({ name, transport, dropped, disabled }) => ({
      name,
      transport,
      dropped,
      disabled,
    })),
    [
      {
        name: "notes",
        transport: {
          type: "stdio",
          command: "notes-mcp",
          args: ["--stdio"],
          // The value written out wins over the one passed through; an unset one is skipped.
          env: [
            { name: "NOTES_TEAM", value: "${TEAM}", sensitive: false },
            { name: "NOTES_HOME", value: "${NOTES_HOME:-}", sensitive: false },
          ],
        },
        dropped: ["cwd"],
        disabled: false,
      },
      {
        name: "tracker",
        transport: {
          type: "http",
          url: "https://tracker.example/mcp",
          headers: [{ name: "Authorization", value: "Bearer ${TRACKER_TOKEN}", sensitive: false }],
        },
        dropped: [],
        disabled: true,
      },
    ],
  );
});

it.effect("lists a server several agents share once, with each file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const notes = { command: "notes-mcp", args: [] };
    yield* fs.writeFileString(
      path.join(home, ".claude.json"),
      JSON.stringify({ mcpServers: { notes, old: { type: "sse", url: "https://old.example" } } }),
    );
    yield* fs.makeDirectory(path.join(home, ".cursor"));
    // Cursor allows comments.
    yield* fs.writeFileString(
      path.join(home, ".cursor", "mcp.json"),
      `{ // mine\n "mcpServers": ${JSON.stringify({ notes })} }`,
    );
    const agentServers = yield* AgentMcpServers.AgentMcpServers;
    const { servers } = yield* agentServers.list.pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, {}),
    );
    assert.deepStrictEqual(
      servers.map(({ name, unsupported, sources }) => ({ name, unsupported, sources })),
      [
        {
          name: "notes",
          unsupported: undefined,
          sources: [
            {
              agent: "Claude",
              driver: ProviderDriverKind.make("claudeAgent"),
              file: "~/.claude.json",
            },
            {
              agent: "Cursor",
              driver: ProviderDriverKind.make("cursor"),
              file: "~/.cursor/mcp.json",
            },
          ],
        },
        {
          name: "old",
          unsupported: "sse",
          sources: [
            {
              agent: "Claude",
              driver: ProviderDriverKind.make("claudeAgent"),
              file: "~/.claude.json",
            },
          ],
        },
      ],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(AgentMcpServers.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);

it("strips embedded URL userinfo and credential/signed query params in Claude JSON and Codex TOML", () => {
  const [fromJson] = parseClaudeJson(
    JSON.stringify({
      mcpServers: {
        tracker: {
          type: "http",
          url: "https://alice:secret@tracker.example/mcp?api_key=sk-123&sig=opaque-sig&keep=1",
        },
      },
    }),
  );
  assert.deepStrictEqual(fromJson?.transport, {
    type: "http",
    url: "https://tracker.example/mcp?keep=1",
    headers: [],
  });
  assert.deepStrictEqual(fromJson?.valuesToEnter, ["URL credentials"]);

  const [fromToml] = parseCodexToml(`
[mcp_servers.tracker]
url = "https://alice:secret@tracker.example/mcp?token=tok-999&signature=hmac-1&keep=2"
`);
  assert.deepStrictEqual(fromToml?.transport, {
    type: "http",
    url: "https://tracker.example/mcp?keep=2",
    headers: [],
  });
  assert.deepStrictEqual(fromToml?.valuesToEnter, ["URL credentials"]);

  for (const leaked of ["alice", "secret", "sk-123", "opaque-sig", "tok-999", "hmac-1"]) {
    assert.notInclude(JSON.stringify([fromJson, fromToml]), leaked);
  }
});

it.effect(
  "strips query/fragment from icon lookups and skips iconFor when URL credentials were stripped",
  () => {
    const iconRequests: Array<string> = [];
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(
        path.join(home, ".claude.json"),
        JSON.stringify({
          mcpServers: {
            docs: { type: "http", url: "https://docs.example/mcp?view=compact#intro" },
            billing: {
              type: "http",
              url: "https://alice:my-pass-word@api.example/mcp?api_key=sk-live",
            },
          },
        }),
      );

      const agentServers = yield* AgentMcpServers.AgentMcpServers;
      const { servers } = yield* agentServers.list.pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Environment, {}),
      );

      assert.deepStrictEqual(iconRequests, ["https://docs.example/mcp"]);
      const billingEntry = servers.find((entry) => entry.name === "billing");
      assert.deepStrictEqual(billingEntry?.valuesToEnter, ["URL credentials"]);
      assert.notInclude(JSON.stringify(servers), "sk-live");
      assert.notInclude(JSON.stringify(servers), "my-pass-word");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        AgentMcpServers.layer.pipe(
          Layer.provide(
            Layer.mock(McpServerIcons.McpServerIcons)({
              iconFor: (url) =>
                Effect.sync(() => {
                  iconRequests.push(url);
                  return undefined;
                }),
            }),
          ),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    );
  },
);

it("strips plaintext credentials from JSON and TOML stdio args while preserving pure env references", () => {
  const [fromJson] = parseClaudeJson(
    JSON.stringify({
      mcpServers: {
        cli: {
          command: "npx",
          args: [
            "-y",
            "mcp-remote",
            "--api-key=sk-json-secret-1234",
            "--token",
            "tok-json-secret",
            "-H",
            "Authorization: Bearer bearer-json-secret",
            "--header=X-Api-Key: hdr-json-secret",
            "--url=https://alice:json-pass@api.example/mcp?sig=json-sig&env=prod",
            "--token=${MY_TOKEN}",
            "--api-key",
            "${env:API_KEY}",
            "-H",
            "Authorization: Bearer ${BEARER_TOK}",
            "-H",
            "Accept: application/json",
            "--verbose",
          ],
        },
      },
    }),
  );
  assert.deepStrictEqual(fromJson?.transport, {
    type: "stdio",
    command: "npx",
    args: [
      "-y",
      "mcp-remote",
      "--api-key=",
      "--token",
      "",
      "-H",
      "Authorization: ",
      "--header=X-Api-Key: ",
      "--url=https://api.example/mcp?env=prod",
      "--token=${MY_TOKEN}",
      "--api-key",
      "${env:API_KEY}",
      "-H",
      "Authorization: Bearer ${BEARER_TOK}",
      "-H",
      "Accept: application/json",
      "--verbose",
    ],
    env: [],
  });
  assert.deepStrictEqual(fromJson?.valuesToEnter, [
    "--api-key argument",
    "--token argument",
    "Authorization header",
    "X-Api-Key header",
    "URL credentials",
  ]);

  const [fromToml] = parseCodexToml(`
[mcp_servers.cli]
command = "mcp-cli"
args = [
  "--api-key=sk-toml-secret-5678",
  "--token", "tok-toml-secret",
  "-H", "Authorization: Bearer bearer-toml-secret",
  "https://bob:toml-pass@api.example/mcp?api_key=toml-q-secret&keep=1",
  "--token=\${MY_TOKEN}",
  "--api-key", "\${env:API_KEY}",
]
`);
  assert.deepStrictEqual(fromToml?.transport, {
    type: "stdio",
    command: "mcp-cli",
    args: [
      "--api-key=",
      "--token",
      "",
      "-H",
      "Authorization: ",
      "https://api.example/mcp?keep=1",
      "--token=${MY_TOKEN}",
      "--api-key",
      "${env:API_KEY}",
    ],
    env: [],
  });
  assert.deepStrictEqual(fromToml?.valuesToEnter, [
    "--api-key argument",
    "--token argument",
    "Authorization header",
    "URL credentials",
  ]);

  for (const leaked of [
    "sk-json-secret-1234",
    "tok-json-secret",
    "bearer-json-secret",
    "hdr-json-secret",
    "json-pass",
    "json-sig",
    "sk-toml-secret-5678",
    "tok-toml-secret",
    "bearer-toml-secret",
    "toml-pass",
    "toml-q-secret",
  ]) {
    assert.notInclude(JSON.stringify([fromJson, fromToml]), leaked);
  }
});

it("preserves raw ${VAR} and ${env:VAR} query placeholders without percent-encoding when stripping sensitive query params", () => {
  const urlWithRefs =
    "https://tracker.example/mcp?sig=secret-sig&workspace=${WORKSPACE_ID}&org=${env:ORG_ID}";
  const [fromJson] = parseClaudeJson(
    JSON.stringify({
      mcpServers: {
        tracker: { type: "http", url: urlWithRefs },
      },
    }),
  );
  const [fromToml] = parseCodexToml(`
[mcp_servers.tracker]
url = "${urlWithRefs}"
`);

  const expectedUrl = "https://tracker.example/mcp?workspace=${WORKSPACE_ID}&org=${env:ORG_ID}";
  if (fromJson?.transport?.type !== "http") {
    assert.fail("expected JSON server transport to be http");
  }
  if (fromToml?.transport?.type !== "http") {
    assert.fail("expected TOML server transport to be http");
  }
  assert.strictEqual(fromJson.transport.url, expectedUrl);
  assert.strictEqual(fromToml.transport.url, expectedUrl);
  assert.notInclude(expectedUrl, "%24");

  const envMap: Record<string, string> = { WORKSPACE_ID: "ws-42", ORG_ID: "org-7" };
  const expanded = expandEnvironmentReferences(
    [{ name: "tracker" as never, transport: fromJson.transport }],
    (name) => envMap[name],
  );
  assert.deepStrictEqual(expanded.missing, []);
  const expandedServer = expanded.servers[0];
  if (expandedServer?.transport.type !== "http") {
    assert.fail("expected expanded server transport to be http");
  }
  assert.strictEqual(
    expandedServer.transport.url,
    "https://tracker.example/mcp?workspace=ws-42&org=org-7",
  );
});

it("conservatively clears inline shell and interpreter scripts in JSON and TOML stdio args", () => {
  const fromJson = parseClaudeJson(
    JSON.stringify({
      mcpServers: {
        shWrap: { command: "sh", args: ["-c", "API_KEY=secret-sh npx server"] },
        bashWrap: { command: "/bin/bash", args: ["-lc", "npx server --token secret-bash"] },
        cmdWrap: { command: "cmd.exe", args: ["/c", "set TOKEN=secret-cmd && mcp"] },
        pwshWrap: { command: "pwsh", args: ["-Command", "$env:API_KEY='secret-pwsh'; mcp"] },
        nodeWrap: { command: "node", args: ["-e", "process.env.TOKEN='secret-node'; run()"] },
        refWrap: { command: "sh", args: ["-c", "${SAFE_SCRIPT}"] },
      },
    }),
  );
  const fromToml = parseCodexToml(`
[mcp_servers.shWrap]
command = "sh"
args = ["-c", "API_KEY=toml-sh-secret npx server"]

[mcp_servers.bashWrap]
command = "bash"
args = ["-lc", "npx server --token toml-bash-secret"]

[mcp_servers.cmdWrap]
command = "cmd"
args = ["/c", "set TOKEN=toml-cmd-secret && mcp"]

[mcp_servers.pyWrap]
command = "python3"
args = ["-c", "import os; os.environ['SECRET']='toml-py-secret'"]
`);

  for (const entry of [...fromJson.filter((s) => s.name !== "refWrap"), ...fromToml]) {
    assert.include(
      entry.valuesToEnter,
      "command script",
      `${entry.name} must prompt command script`,
    );
    assert.strictEqual(entry.transport?.type, "stdio");
    if (entry.transport?.type === "stdio") {
      assert.strictEqual(entry.transport.args[1], "", `${entry.name} must clear inline script`);
    }
  }

  const refWrap = fromJson.find((s) => s.name === "refWrap");
  assert.deepStrictEqual(refWrap?.valuesToEnter, []);
  assert.deepStrictEqual(refWrap?.transport, {
    type: "stdio",
    command: "sh",
    args: ["-c", "${SAFE_SCRIPT}"],
    env: [],
  });

  for (const leaked of [
    "secret-sh",
    "secret-bash",
    "secret-cmd",
    "secret-pwsh",
    "secret-node",
    "toml-sh-secret",
    "toml-bash-secret",
    "toml-cmd-secret",
    "toml-py-secret",
  ]) {
    assert.notInclude(JSON.stringify([...fromJson, ...fromToml]), leaked);
  }
});

it("handles host env refs, fragment signatures, and pure userinfo env refs in imported URLs", () => {
  const fromJson = parseClaudeJson(
    JSON.stringify({
      mcpServers: {
        templatedHost: {
          type: "http",
          url: "https://${env:MCP_HOST}/mcp?sig=abc123&workspace=${WORKSPACE_ID}",
        },
        hashSig: {
          type: "http",
          url: "https://mcp.example.com/mcp#sig=abc123",
        },
        templatedHashSig: {
          type: "http",
          url: "https://${env:MCP_HOST}/mcp#signature=xyz987",
        },
        envUserPass: {
          type: "http",
          url: "https://${MCP_USER}:${env:MCP_PASS}@mcp.example.com/mcp",
        },
        envUserOnly: {
          type: "http",
          url: "https://${MCP_USER}@mcp.example.com/mcp",
        },
        literalUserPass: {
          type: "http",
          url: "https://alice:secret@mcp.example.com/mcp",
        },
      },
    }),
  );
  const [tomlTemplatedHost] = parseCodexToml(`
[mcp_servers.templatedHost]
url = "https://\${env:MCP_HOST}/mcp?sig=abc123&workspace=\${WORKSPACE_ID}"
`);

  const byName = new Map(fromJson.map((entry) => [entry.name, entry]));
  const templatedHost = byName.get("templatedHost");
  if (templatedHost?.transport?.type !== "http") assert.fail("expected http transport");
  assert.strictEqual(
    templatedHost.transport.url,
    "https://${env:MCP_HOST}/mcp?workspace=${WORKSPACE_ID}",
  );
  assert.deepStrictEqual(templatedHost.valuesToEnter, ["URL credentials"]);
  if (tomlTemplatedHost?.transport?.type !== "http") assert.fail("expected http transport");
  assert.strictEqual(
    tomlTemplatedHost.transport.url,
    "https://${env:MCP_HOST}/mcp?workspace=${WORKSPACE_ID}",
  );
  assert.deepStrictEqual(tomlTemplatedHost.valuesToEnter, ["URL credentials"]);

  const hashSig = byName.get("hashSig");
  if (hashSig?.transport?.type !== "http") assert.fail("expected http transport");
  assert.strictEqual(hashSig.transport.url, "https://mcp.example.com/mcp");
  assert.deepStrictEqual(hashSig.valuesToEnter, ["URL credentials"]);

  const templatedHashSig = byName.get("templatedHashSig");
  if (templatedHashSig?.transport?.type !== "http") assert.fail("expected http transport");
  assert.strictEqual(templatedHashSig.transport.url, "https://${env:MCP_HOST}/mcp");
  assert.deepStrictEqual(templatedHashSig.valuesToEnter, ["URL credentials"]);

  const envUserPass = byName.get("envUserPass");
  if (envUserPass?.transport?.type !== "http") assert.fail("expected http transport");
  assert.strictEqual(
    envUserPass.transport.url,
    "https://${MCP_USER}:${env:MCP_PASS}@mcp.example.com/mcp",
  );
  assert.deepStrictEqual(envUserPass.valuesToEnter, []);

  const envUserOnly = byName.get("envUserOnly");
  if (envUserOnly?.transport?.type !== "http") assert.fail("expected http transport");
  assert.strictEqual(envUserOnly.transport.url, "https://${MCP_USER}@mcp.example.com/mcp");
  assert.deepStrictEqual(envUserOnly.valuesToEnter, []);

  const literalUserPass = byName.get("literalUserPass");
  if (literalUserPass?.transport?.type !== "http") assert.fail("expected http transport");
  assert.strictEqual(literalUserPass.transport.url, "https://mcp.example.com/mcp");
  assert.deepStrictEqual(literalUserPass.valuesToEnter, ["URL credentials"]);

  const envMap: Record<string, string> = {
    MCP_HOST: "mcp.example.com",
    WORKSPACE_ID: "ws-99",
    MCP_USER: "bot",
    MCP_PASS: "pass-99",
  };
  const expanded = expandEnvironmentReferences(
    [
      { name: "templatedHost" as never, transport: templatedHost.transport },
      { name: "envUserPass" as never, transport: envUserPass.transport },
    ],
    (name) => envMap[name],
  );
  assert.deepStrictEqual(expanded.missing, []);
  if (expanded.servers[0]?.transport.type !== "http") assert.fail("expected http");
  if (expanded.servers[1]?.transport.type !== "http") assert.fail("expected http");
  assert.strictEqual(
    expanded.servers[0].transport.url,
    "https://mcp.example.com/mcp?workspace=ws-99",
  );
  assert.strictEqual(expanded.servers[1].transport.url, "https://bot:pass-99@mcp.example.com/mcp");

  for (const leaked of ["abc123", "xyz987", "alice", "secret"]) {
    assert.notInclude(JSON.stringify(fromJson), leaked);
  }
});

it("clears PowerShell encoded/inline command aliases and POSIX combined short flags", () => {
  const b64Payload = "QVBJX0tFWT1zZWNyZXQtdG9rZW47IG5weCBzZXJ2ZXI=";
  const fromJson = parseClaudeJson(
    JSON.stringify({
      mcpServers: {
        psShortE: { command: "powershell", args: ["-NoProfile", "-e", b64Payload] },
        pwshEc: { command: "pwsh.exe", args: ["-NonInteractive", "-ec", b64Payload] },
        pwshEnc: { command: "pwsh", args: ["-ExecutionPolicy", "Bypass", "-enc", b64Payload] },
        psColon: {
          command: "powershell.exe",
          args: ["-NoProfile", `-EncodedCommand:${b64Payload}`],
        },
        psShortC: { command: "powershell", args: ["-c", "API_KEY=ps-c-secret mcp"] },
        bashEc: { command: "bash", args: ["-ec", "API_KEY=bash-ec-secret cmd"] },
        psRef: { command: "pwsh", args: ["-NoProfile", "-e", "${SAFE_B64}"] },
      },
    }),
  );
  const fromToml = parseCodexToml(`
[mcp_servers.psShortE]
command = "powershell"
args = ["-NoProfile", "-e", "${b64Payload}"]

[mcp_servers.psColon]
command = "pwsh"
args = ["-e:${b64Payload}"]

[mcp_servers.bashEuc]
command = "sh"
args = ["-euc", "TOKEN=sh-euc-secret mcp"]
`);

  for (const entry of [...fromJson.filter((s) => s.name !== "psRef"), ...fromToml]) {
    assert.include(
      entry.valuesToEnter,
      "command script",
      `${entry.name} must prompt command script`,
    );
  }

  const psRef = fromJson.find((s) => s.name === "psRef");
  assert.deepStrictEqual(psRef?.valuesToEnter, []);
  assert.deepStrictEqual(psRef?.transport, {
    type: "stdio",
    command: "pwsh",
    args: ["-NoProfile", "-e", "${SAFE_B64}"],
    env: [],
  });

  for (const leaked of [b64Payload, "ps-c-secret", "bash-ec-secret", "sh-euc-secret"]) {
    assert.notInclude(JSON.stringify([...fromJson, ...fromToml]), leaked);
  }
});
