# Gojiberry for AI agents

Find B2B leads that show buying signals and run LinkedIn and email outreach from your AI agent.

[Gojiberry](https://gojiberry.ai) watches buying signals: people engaging with a competitor's or a creator's LinkedIn posts, job changes, new decision makers, companies that are hiring or just raised money, tech stack, and visitors of your website. It scores the leads against your ideal customer profile, finds their emails, and contacts them through LinkedIn and email campaigns.

This repository connects Gojiberry to AI agents:

- the hosted MCP server, `https://mcp.gojiberry.ai/mcp` (64 tools);
- an Agent Skill with a zero-dependency CLI, in [`skills/gojiberry`](skills/gojiberry);
- plugins for Cursor, Gemini CLI, and [DeepSeek Harness](plugins/dsh-gojiberry).

## Install

| Agent | How |
| --- | --- |
| ChatGPT | [gojiberry.ai/chat-gpt](https://gojiberry.ai/chat-gpt) |
| Claude (claude.ai, Cowork) | [gojiberry.ai/claude-cowork](https://gojiberry.ai/claude-cowork) |
| Claude Code | `claude mcp add --transport http gojiberry https://mcp.gojiberry.ai/mcp`, then `/mcp` to sign in |
| Codex | `codex mcp add gojiberry --url https://mcp.gojiberry.ai/mcp --bearer-token-env-var GOJIBERRY_API_KEY` |
| Cursor | **Gojiberry AI** in the [Cursor Marketplace](https://cursor.com/marketplace), or [manual setup](#cursor-manual-setup) |
| VS Code (Copilot) | [`.vscode/mcp.json`](#vs-code) |
| Gemini CLI | `gemini extensions install https://github.com/romangojiberryAI/gojiberry-mcp` |
| OpenClaw | `openclaw skills install git:romangojiberryAI/gojiberry-mcp` |
| Any agent that reads skills (Claude Code, Cursor, Codex, OpenCode, ...) | `npx skills add https://github.com/romangojiberryAI/gojiberry-mcp/tree/main/skills/gojiberry` |
| DeepSeek Harness | `dsh plugin --profile web add dsh-gojiberry` ([details](plugins/dsh-gojiberry)) |
| Terminal and scripts | `npx gojiberry tools` ([CLI](#cli)) |

Grok, Kimi, Muse, Dots, NanoClaw, and more: see [Use Gojiberry with](#use-gojiberry-with).

## Sign in

MCP clients that support OAuth sign in with your Gojiberry account. Everywhere else, use an API key: app.gojiberry.ai → Settings → API → Create API Key, then set it in `GOJIBERRY_API_KEY`. The account needs an active Gojiberry plan.

## What you can ask

- "Find 50 Heads of Sales in France at SaaS companies that are hiring, and import the new ones into my Q1 list."
- "Build an agent that finds people engaging with my competitors' LinkedIn posts, and contact them with a three-step LinkedIn sequence."
- "Who should I contact today?"
- "Find the emails of the leads who replied this week."
- "Draft answers to my unread LinkedIn replies."
- "Show me the leads waiting for review in my Founders campaign."
- "Pause my Founders campaign."
- "Send every interested reply to my n8n webhook."
- "How did my campaigns do last month?"

Searching is free. The agent asks before anything that spends credits (revealing a lead costs 0.5 credit, a found email 1 credit), changes data, or contacts someone.

## Tools

| Area | Tools |
| --- | --- |
| Lead directory | `search_leads`, `reveal_leads`, `search_companies`, `reveal_companies`, `get_directory_industries`, `get_directory_locations` |
| Contacts | `list_contacts`, `get_contact`, `get_contact_company`, `create_contact`, `update_contact`, `approve_contact`, `reject_contact`, `unreject_contact`, `delete_contact`, `add_contact_signal`, `enrich_contact_email`, `enrich_contact_phone`, `get_intent_type_counts`, `list_excluded_contacts`, `delete_excluded_contact` |
| Lists | `list_lists`, `get_list`, `create_list`, `add_contacts_to_list`, `remove_contacts_from_list` |
| Source agents (lead finders) | `list_sources`, `get_agent`, `create_source`, `update_source`, `delete_source`, `launch_source_signal`, `get_agent_logs`, `get_source_advanced_qualification`, `replace_source_advanced_qualification`, `get_source_advanced_qualification_results`, `set_source_advanced_qualification_answer` |
| Campaigns | `list_campaigns`, `get_campaign`, `create_campaign`, `update_campaign`, `activate_campaign`, `pause_campaign`, `delete_campaign`, `get_campaign_logs`, `get_campaign_queue`, `get_campaign_email_queue`, `list_email_seats` |
| LinkedIn inbox | `list_unibox_threads`, `get_unibox_thread_messages`, `get_unibox_for_contact`, `download_unibox_attachment`, `send_unibox_message` |
| Webhooks | `list_webhooks`, `create_webhook`, `update_webhook`, `delete_webhook` |
| Account and team | `get_organization`, `list_organization_members`, `get_current_user`, `get_user_permissions`, `get_team_activity`, `list_team_activity_members`, `impersonate_user` |

Each tool's description states its cost, its limits, and what to call before and after it.

## CLI

The CLI talks to the MCP server, so any agent that can run a command can use Gojiberry. Node 18+, no dependencies.

```bash
npx gojiberry auth:login          # browser sign-in; or set GOJIBERRY_API_KEY
npx gojiberry tools               # every tool, marked read or write
npx gojiberry schema search_leads
npx gojiberry call search_leads '{"jobTitle":["Head of Sales"],"location":["France"],"limit":25}'
npx gojiberry call reveal_leads '{"ids":[1234567890],"listId":321}' --yes
```

Read tools run directly. Write tools (credits, messages, changes) need `--yes`, which an agent adds only after the user agreed. Exit codes: 0 done, 1 tool error, 2 usage error or confirmation needed, 3 credentials missing or refused. From a clone, run `node skills/gojiberry/scripts/gojiberry.mjs` instead of `npx gojiberry`.

## Automations: n8n, Make, Zapier, CRMs

Webhooks push Gojiberry events to any HTTPS URL: `on_lead_created`, `on_lead_reply`, `on_lead_email_reply`, `on_lead_interested`, `on_lead_updated`, and `on_daily_recap`. Create them in the app (Integrations → Webhooks) or ask your agent. The REST API is documented at [dev.gojiberry.ai](https://dev.gojiberry.ai).

## Cursor manual setup

Add this to `~/.cursor/mcp.json` to sign in with OAuth:

```json
{
  "mcpServers": {
    "gojiberry": {
      "url": "https://mcp.gojiberry.ai/mcp"
    }
  }
}
```

Or use an API key:

```json
{
  "mcpServers": {
    "gojiberry": {
      "url": "https://mcp.gojiberry.ai/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_API_KEY"
      }
    }
  }
}
```

## VS Code

Add this to `.vscode/mcp.json`. VS Code asks for the API key once and stores it securely:

```json
{
  "inputs": [
    {
      "type": "promptString",
      "id": "gojiberry-api-key",
      "description": "Gojiberry API key (app.gojiberry.ai → Settings → API)",
      "password": true
    }
  ],
  "servers": {
    "gojiberry": {
      "type": "http",
      "url": "https://mcp.gojiberry.ai/mcp",
      "headers": {
        "Authorization": "Bearer ${input:gojiberry-api-key}"
      }
    }
  }
}
```

## Use Gojiberry with

[Claude Cowork](https://gojiberry.ai/claude-cowork) · [ChatGPT](https://gojiberry.ai/chat-gpt) · [Grok Bot](https://gojiberry.ai/grok-bot) · [Gemini](https://gojiberry.ai/gemini) · [OpenClaw](https://gojiberry.ai/openclaw) · [Muse](https://gojiberry.ai/muse) · [Dots](https://gojiberry.ai/dots) · [Kimi](https://gojiberry.ai/kimi) · [DeepSeek](https://gojiberry.ai/deepseek) · [NanoClaw](https://gojiberry.ai/nanoclaw)

## Documentation

- Developer docs, MCP server and REST API: [dev.gojiberry.ai](https://dev.gojiberry.ai/mcp-server)
- Help center: [Using the Gojiberry MCP server](https://help.gojiberry.ai/en/articles/14540015-using-the-gojiberry-mcp-server)

## Development

```bash
npm test                                            # CLI, against a local mock server
cd plugins/dsh-gojiberry && npm install && npm test # DeepSeek Harness plugin
```

The root `SKILL.md`, which `openclaw skills install git:` needs, is a copy of `skills/gojiberry/SKILL.md` with the script path adjusted. Edit `skills/gojiberry/SKILL.md`, then copy it over: `npm test` fails until they match.

## License

MIT
