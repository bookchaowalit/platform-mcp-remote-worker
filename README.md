# Solo Empire remote MCP

ปลายทาง MCP แบบ Streamable HTTP บน Cloudflare Workers ใช้ URL เดิมข้ามการเปิด
แชตและการ restart โดยไม่ต้องเปิดเครื่องหลักค้างไว้ บริการนี้เป็นช่องทาง agent
สำหรับเรียก API ที่มีเจ้าของและโฮสต์ของตนเอง ไม่ย้าย SQLite หรือรวม business
runtime เข้าด้วยกัน

## สถานะที่ตรวจจริง — 4 ตุลาคม 2026

- Hosted endpoint: `https://solo-empire-mcp-remote.bookchaowalit.workers.dev/mcp`
- SDK client ใหม่เชื่อมต่อ, list และ call ได้; ไม่มี token ตอบ `401`
- Codex bridge process ใหม่เรียก remote ได้ และตั้งค่า user-level config แล้ว
- AI, Agency CRM และ Income CRM ตอบ health `200`; อ่าน workspace ของ CRM
  ทั้งสองได้ การอ่าน AI status ยัง `not_configured` หากไม่มี token ที่ gateway ยอมรับ
- พบ Income read timeout หนึ่งรอบใน smoke test แรก จึงเพิ่ม deadline จาก 8 เป็น
  15 วินาที หลัง deploy รุ่นแก้ไข อ่าน CRM ทั้งสองผ่านจาก client SDK ใหม่สองชุด
  และ bridge process ใหม่ที่ดึงสิทธิ์จาก Infisical โดยไม่ใส่ token ใน config
- ยังไม่ได้สังเกต uptime ต่อเนื่อง 24 ชั่วโมง และยังไม่ครอบคลุม local MCP ทุก tool

ตรวจซ้ำโดยพิมพ์เฉพาะผล protocol/สถานะ ไม่พิมพ์ข้อมูล workspace:

```bash
python3 verify.py
python3 verify.py --bridge
```

## ขอบเขต

| Tool | บริการ | สิทธิ์ |
|---|---|---|
| `list_remote_services` | รายการ upstream และสถานะการตั้งค่า | metadata |
| `check_remote_services` | health ของ AI, Agency CRM และ Income CRM | GET; ไม่คืน body |
| `get_ai_status` | Central AI Gateway | GET `/api/ai/status` |
| `get_agency_workspace` | Agency CRM | GET workspace |
| `get_income_workspace` | Income CRM | GET workspace |
| `list_cells` | รายชื่อ cell ใน tool hub, host และสถานะ token | metadata |
| `describe_cell` | operation ย่อจาก `/openapi.json` ของ cell (cache 5 นาที) | GET สาธารณะ; ไม่ส่ง token |
| `call_cell` | cell API ใต้ `/v1/` ของ cell ใน allowlist | GET/POST/PATCH/PUT ด้วย token `owner-mcp`; ไม่มี DELETE |
| `knowledge_search` | platform-knowledge-api: ค้น catalog เอกสารระบบ (metadata) | GET; อ่านอย่างเดียว |
| `knowledge_list` | platform-knowledge-api: รายการเอกสารในคลังตาม prefix (metadata) | GET; อ่านอย่างเดียว |
| `knowledge_get` | platform-knowledge-api: เนื้อหาเอกสารหนึ่งฉบับ ทีละหน้า 64 KiB | GET; อ่านอย่างเดียว |
| `ask_ai_answer` | Central AI Gateway: ค้นเว็บแล้วตอบพร้อมแหล่งอ้างอิง | POST `/api/ai/answer` ด้วย token `ai:search`; ใช้เงินต่อครั้ง |

MCP เดิมใน `solo-empire/infra/mcp-server/` ยังเป็น local และมีเครื่องมือเพิ่มเติมที่พึ่ง
SQLite, filesystem และ Python เครื่องมือเหล่านั้นไม่ได้กลายเป็น hosted โดย
อัตโนมัติ การเพิ่ม upstream ต้องมี API ที่ deploy แล้วและผ่านการตรวจสิทธิ์ก่อน
ไม่มี arbitrary HTTP proxy, remote shell หรือการส่งข้อความในปลายทาง remote รุ่นนี้
(`call_cell` เรียกได้เฉพาะ host ที่ fix ไว้ในโค้ด ดู Tool hub) AI generation มีทางเดียวคือ
`ask_ai_answer` (อนุมัติโดยเจ้าของ 2026-12-09) ดูหัวข้อด้านล่าง

### `ask_ai_answer` (ค้นเว็บแล้วตอบ)

- เรียก `POST https://api.bookchaowalit.com/api/ai/answer` (Central AI Gateway SPEC-006) ด้วย secret
  `AI_API_SEARCH_TOKEN` (scope `ai:search`; `manage.py deploy` ดึงจาก Infisical `/ai-gateway`
  key `AI_GATEWAY_API_SEARCH_TOKEN`) ไม่มี secret ตอบ `not_configured` โดยไม่เรียก gateway
- input: `question` (1-1000 ตัวอักษร), `max_searches` 1-5, `context_size` low/medium/high,
  `allowed_domains` (hostname ล้วน ไม่เกิน 20) ส่วนอื่นของ body fix ในโค้ด: `privacy_class: public`,
  route `mcp-hub-answer`, profile `balanced`, token_budget 4096, max_output_tokens 1500
  คำถามจึงต้องเป็นข้อมูลสาธารณะเท่านั้น
- กันข้อมูลส่วนตัวหลุด (audit 2026-12-09): คำถามที่มีอีเมล เลข 9 หลักขึ้นไป (เบอร์โทร เลขบัตร),
  UUID หรือรหัสรายการแบบ hex/cuid ถูกปฏิเสธเป็น `private_data_suspected` โดยไม่เรียก gateway และ
  เรียกใน JSON-RPC batch ไม่ได้ (`batch_not_allowed`) จึงอ่าน CRM แล้วส่งออกในคำขอเดียวกันไม่ได้
  ที่ยังเหลือ: agent ยังเรียบเรียงข้อเท็จจริงจาก CRM (ชื่อ มูลค่าดีล) เป็นคำถามในคำขอถัดไปได้ การกันเต็มรูปแบบ
  ต้องให้เจ้าของอนุมัติคำถามก่อนส่ง (endpoint นี้ไม่มี session จึงถามผ่าน elicitation ไม่ได้) หรือแยก tool
  ค้นเว็บไว้ใน connector ที่อ่าน CRM ไม่ได้
- คืน `answer`, `citations` (`title`, `url`), `searches`, `model`, `estimated_cost_usd`;
  error เป็นสถานะคงที่ (`http_error` + `http_status`, `invalid_response`, `timeout`, ...) ไม่ส่งข้อความจาก gateway
- deadline 90 วินาที, response ไม่เกิน 512 KiB, ไม่ตาม redirect, token ถูก redact
- ใช้เงิน provider (ค่าค้นเว็บ $0.01 ต่อครั้งบวก token) จึง annotation `readOnlyHint: false` และ
  `MCP_READONLY = "1"` ปิด tool นี้ (`read_only`)

### `knowledge_*` (คลังความรู้ อ่านอย่างเดียว)

เปิดโดยเจ้าของ 2026-12-15 เพื่อให้ AI ทุกตัวที่ต่อ endpoint นี้อ่านคลังความรู้เดียวกันได้
(space `knowledge-base`: เป้าหมาย แผน การตัดสินใจ บทบาท ไดอารี่; `architecture-docs`: เอกสารระบบ)

- Worker ออก token เอง: RS256 อายุ 60 วินาที, `aud=knowledge-api`, `scope=knowledge:read`,
  `tenant_id=owner` ค่าพวกนี้ fix ในโค้ด argument ของ tool เปลี่ยนไม่ได้
- กุญแจเป็นของ hub เอง (Infisical `/mcp-hub` `KNOWLEDGE_READER_PRIVATE_KEY_PEM`) ฝั่ง API ใส่ public key
  ไว้ใน `KNOWLEDGE_API_AUTH_EXTRA_PUBLIC_KEY` (รายการกุญแจอ่าน) และต้องไม่อยู่ใน
  `KNOWLEDGE_API_AUTH_WRITE_KEYS` กุญแจของ MCP บนเครื่องเจ้าของ (`/knowledge-mcp`) ไม่ส่งมาที่ Worker
- ตรวจจริง 2026-12-15: Worker อ่านได้อย่างเดียวเพราะโค้ดส่งแต่ GET ด้วย scope อ่าน แต่ API ที่ deploy อยู่
  (build 2026-12-10 ก่อน commit `268345b`) ยังรับ token scope เขียนจากกุญแจอ่านทุกชุด รวมกุญแจนี้
  จนกว่าจะ deploy platform-knowledge-api รุ่นที่มี `KNOWLEDGE_API_AUTH_WRITE_KEYS` การกัน "กุญแจหลุดแล้วเขียนได้"
  ยังไม่มีผล ตรวจซ้ำ: token scope เขียนที่เซ็นด้วยกุญแจนี้ต้องได้ 401
- ส่งเฉพาะ GET ไปสาม path ที่ fix: `/api/v1/knowledge`, `/api/v1/store/documents`,
  `/api/v1/store/document`; host ต้องอยู่ใน `KNOWLEDGE_HOSTS`; ไม่ตาม redirect; deadline 15 วินาที
- `knowledge_get` คืนเนื้อหาทีละหน้าไม่เกิน 64 KiB พร้อม `next_offset`; error เป็นสถานะคงที่
  ไม่ส่งข้อความจาก API; token และกุญแจถูก redact จาก output
- **สถานะ: ปิดอยู่** (`KNOWLEDGE_API_ORIGIN = ""` ใน `wrangler.toml`; tool ตอบ `not_configured` และ
  `manage.py deploy` ไม่ส่งกุญแจขึ้น Worker) เปิดเมื่อ API รุ่นที่บังคับ write key ถูก deploy และตรวจแล้วว่า
  token scope เขียนจากกุญแจนี้ได้ 401: ใส่ origin ของ API แล้ว deploy ปิดอีกครั้งด้วยค่าว่าง หรือเอา public key ของ hub ออกจาก API
- `knowledge_get` เรียกใน JSON-RPC batch ไม่ได้ (`batch_not_allowed`) เพราะต้องโหลดทั้งเอกสารก่อนตัดหน้า; อ่าน response ได้ไม่เกิน
  12 MiB (เอกสารที่ JSON ใหญ่กว่านั้นตอบ `response_too_large`); `offset` นับเป็นหน่วย UTF-16
- ปิดแล้ว `manage.py deploy` ลบ binding ของกุญแจออกจาก Worker ด้วย; เปิดแล้วขาดกุญแจหรือ subject ตัวใดตัวหนึ่ง deploy จะหยุด
  (`knowledge_credentials_missing`)
- `knowledge_get` อ่านเฉพาะเอกสารข้อความ: ไฟล์ binary คืน metadata กับ `content_omitted: binary`; หน้าถัดไปต้องส่ง
  `version = next_version` เพื่อไม่ให้เนื้อหาเลื่อนถ้าเอกสารถูกแก้ระหว่างอ่าน
- ข้อควรรู้: endpoint เดียวกันมี `ask_ai_answer` ที่ส่งคำถามออกไปค้นเว็บ agent จึงอาจนำข้อความจากคลัง
  ไปเรียบเรียงเป็นคำถามได้ (ข้อจำกัดเดียวกับ CRM ด้านบน)

### `knowledge_note` และ `/gpt/note` (กล่องรับโน้ต เขียนได้อย่างเดียว)

ให้ AI ภายนอก (MCP client และ ChatGPT GPT Action) บันทึกโน้ตสั้น ๆ เข้าคลังความรู้ได้ โดยทำได้แค่สร้างไฟล์ใหม่ใน inbox
แก้ไข ลบ หรืออ่านเอกสารอื่นไม่ได้ (API ปฏิเสธเอง)

- `knowledge_note` (MCP) รับ `title`, `content`, `tags?` และส่ง `source = claude` เสมอ; `POST /gpt/note` รับ JSON
  แบบเดียวกันและส่ง `source = chatgpt` (field อื่นนอกจากนี้ถูกปฏิเสธ จะส่ง `source` หรือ `path` เองไม่ได้)
- ขอบเขต: `title` 1–200 ตัวอักษร ห้ามว่างหรือมีอักขระควบคุม; `content` ไม่เกิน 64 KiB (UTF-8); `tags` ไม่เกิน 10 ตัว
  ตัวพิมพ์เล็ก a-z 0-9 และขีดคั่นเดียว
- Worker ออก token เอง: RS256 อายุ 60 วินาที `scope=knowledge:inbox` ด้วยกุญแจแยก secret `KNOWLEDGE_INBOX_PRIVATE_KEY_PEM`
  (ไม่ใช่กุญแจอ่าน) ฝั่ง API ต้องใส่ public key ของกุญแจนี้ใน `KNOWLEDGE_API_AUTH_INBOX_KEYS` กุญแจอ่านและเขียนใช้เรียก inbox ไม่ได้
- ไม่เรียกใน JSON-RPC batch (`batch_not_allowed`) และไม่ทำงานเมื่อ `MCP_READONLY = "1"` (`read_only`)
- **สถานะ: ปิดอยู่** ต้องมีทั้ง `KNOWLEDGE_API_ORIGIN` และ secret `KNOWLEDGE_INBOX_PRIVATE_KEY_PEM` ถึงจะทำงาน
  ไม่ครบตอบ `not_configured` โดยไม่เรียก API `manage.py deploy` ส่งกุญแจนี้ขึ้น Worker เฉพาะตอนที่มีครบ
  และลบ binding ออกเมื่อไม่มี

### `/gpt/*` (GPT Action ของ ChatGPT)

GPT Action ใช้ OpenAPI กับ API key ไม่ใช่ MCP จึงมี REST แยกที่ใช้ตัวตรวจสิทธิ์ของตัวเอง:

- `GET /gpt/openapi.json` สาธารณะ (ไม่มี secret อยู่ในนั้น) เป็น OpenAPI 3.1 ของสองการทำงานข้างล่าง โดย server URL คือ `PUBLIC_ORIGIN`
- `POST /gpt/note` บันทึกโน้ตเหมือน `knowledge_note` (source `chatgpt`) ตอบ `{status, space, path, version}`
- `GET /gpt/search?q=&limit=` ค้นเฉพาะโฟลเดอร์ใน `GPT_READ_PREFIXES` (JSON list ของ `{"space","prefix"}` ไม่เกิน 5 รายการ
  และ prefix ต้องลงท้ายด้วย `/`) ตอบเฉพาะ path, title และ snippet สั้น ๆ ไม่ส่งเอกสารทั้งฉบับ อ่านไม่เกิน 30 เอกสารต่อการค้น
  `limit` 1–20 (ค่าเริ่ม 10) ค้นด้วย token อ่านเดิม
- ตัวตรวจสิทธิ์แยก: bearer ต้องตรงกับ secret `GPT_TOKEN_SHA256` (Worker เก็บแค่ SHA-256 ของ `GPT_ACTION_TOKEN` ใน Infisical
  `/mcp-hub`) เทียบแบบ constant-time token MCP ใช้กับ `/gpt/*` ไม่ได้ และ token GPT ใช้กับ `/mcp` ไม่ได้
- host และ Origin ตรวจแบบเดียวกับ `/mcp`; ไม่มี token ตอบ 503 `not_configured`; ไม่มี path ที่ไม่รู้จัก ตอบ 404
- **สถานะ: ปิดอยู่** `GPT_READ_PREFIXES = ""` ใน `wrangler.toml` และยังไม่มี `GPT_ACTION_TOKEN` ใน Infisical
  `/gpt/note` ต้องมี inbox ด้านบน และ `/gpt/search` ต้องมี `KNOWLEDGE_API_ORIGIN` กับกุญแจอ่าน
- วิธีเปิด (เจ้าของทำเอง): สร้าง `GPT_ACTION_TOKEN` ใน Infisical `/mcp-hub`; ใส่ public key ของ inbox ใน
  `KNOWLEDGE_API_AUTH_INBOX_KEYS` ของ API และ deploy; ตั้ง `GPT_READ_PREFIXES` ใน `wrangler.toml` แล้ว `python3 manage.py deploy`;
  ใน GPT builder ตั้ง Action เป็น API key (Bearer) ด้วยค่าเดียวกับ `GPT_ACTION_TOKEN` และ import OpenAPI จาก `/gpt/openapi.json`
- ข้อจำกัด: การค้นอ่านทีละเอกสารผ่าน API จึงช้าเมื่อโฟลเดอร์ใหญ่ และผลค้นจำกัดที่ 30 เอกสารต่อครั้ง (`truncated` บอกเมื่อหยุดก่อนครบ)

## Tool hub

Tool hub ทำให้ Claude/Codex บนเครื่องใดก็ได้หรือ cloud session เข้าถึง cell API
ของ Solo Empire ทุกตัวผ่าน endpoint เดียว
`https://solo-empire-mcp-remote.bookchaowalit.workers.dev/mcp` โดยไม่ต้องตั้ง MCP
แยกต่อ cell ลำดับที่ agent ควรใช้: `list_cells` → `describe_cell(cell)` →
`call_cell(cell, method, path, query?, body?, idempotency_key?, if_match?)`

Book Platform services (`platform-commerce`, `platform-communication`, `platform-data`,
`platform-developer`, `platform-logistics`, `platform-media`, `platform-payment` (อ่านอย่างเดียว),
`platform-security`, `platform-workflow`; เพิ่ม 2026-11-03) รับเฉพาะ token ของ platform-identity ที่ผูก audience
ของตัวเอง hub จึงเป็น identity service client `mcp-hub` (`client_credentials` +
`private_key_jwt`, key ใน secret `IDENTITY_CLIENT_PRIVATE_KEY_PEM`, Infisical `/mcp-hub`)
ขอ token ต่อ audience พร้อม scope ของเจ้าของสำหรับ service นั้น (`PLATFORM_CELLS` ใน
`src/worker.ts`) และ cache ไว้จนใกล้หมดอายุ scope ของเครื่อง (`jobs:work`,
`quotas:reserve`/`settle`), `quotas:write`, `audit:write` และ scope เขียนของ payment ไม่ได้ให้ hub

รายชื่อ cell อยู่ใน `CELLS` ของ `wrangler.toml` (JSON ชื่อ → HTTPS base URL;
27 cell ของเจ้าของ + `tasks` = tasks-api ของ platform-empire; ไม่มีระบบของลูกค้า
และไม่มี CRM ที่ใช้ token แบบอื่น) เพิ่ม cell ใหม่ต้องแก้ทั้ง `CELLS` และ
`CELL_HOSTS` ใน `src/worker.ts` เทสต์บังคับให้สองที่ตรงกันพอดี

### เชื่อม agent

Claude Code (เครื่องใดก็ได้): config เก็บแค่ชื่อตัวแปร `${SOLO_MCP_REMOTE_TOKEN}`
(ใส่ single quote เพื่อไม่ให้ shell แทนค่า) Claude Code แทนค่าตอนเชื่อมต่อ token
จริงจึงไม่ถูกเขียนลง `~/.claude.json` ก่อนเปิด session ให้ export ค่าจาก Infisical `/mcp`
(หรือตั้งเป็น environment variable ของ cloud environment):

```bash
claude mcp add --transport http solo-empire https://solo-empire-mcp-remote.bookchaowalit.workers.dev/mcp --header 'Authorization: Bearer ${SOLO_MCP_REMOTE_TOKEN}'
export SOLO_MCP_REMOTE_TOKEN="$(infisical secrets get SOLO_MCP_REMOTE_TOKEN --path /mcp --plain --silent)"
```

Codex: `python3 manage.py configure --endpoint https://solo-empire-mcp-remote.bookchaowalit.workers.dev/mcp`
เพิ่ม entry `solo-empire-remote` ที่รัน `launch.py` ซึ่งดึง token จาก Infisical
ตอนเริ่ม ไม่มีค่า token ใน `~/.codex/config.toml`

Cloud session (Claude Code บนเว็บ, CI agent): ตั้ง `SOLO_MCP_REMOTE_TOKEN` เป็น
secret/env var ของ environment นั้น แล้วใช้คำสั่ง `claude mcp add` ด้านบน (หรือ
`.mcp.json` ที่อ้าง `${SOLO_MCP_REMOTE_TOKEN}`) ห้าม commit ค่า token

### Security model

- สองชั้นของสิทธิ์: client ต้องมี `SOLO_MCP_REMOTE_TOKEN` (Worker เก็บแค่ SHA-256)
  และ Worker เรียก cell ด้วย delegated JWT `owner-mcp` (RS256; `aud` ทุก cell;
  scope อ่าน/เขียน ไม่มี delete/approve) ใน secret `EMPIRE_OWNER_MCP_TOKEN`
  cell เป็นผู้ตัดสินสิทธิ์สุดท้ายและเห็น channel `X-Empire-Channel: mcp`
- ไม่มี proxy อิสระ: base URL ต้องเป็น HTTPS origin และ host ต้องอยู่ใน
  `CELL_HOSTS` ที่ fix ในโค้ด entry อื่นถูกตัดทิ้งและแสดงใน `rejected`
- `call_cell`: method เฉพาะ GET/POST/PATCH/PUT (ไม่มี DELETE); path ต้องขึ้นต้น
  `/v1/` ไม่มี `..`, `//`, scheme/host, `%`, query string; query เป็น object แบน
  (string/number/bool); body เป็น JSON object ไม่เกิน 64 KiB; ไม่ตาม redirect;
  deadline 15 วินาที; อ่าน response ได้ไม่เกิน 2 MiB (เกินตอบ `response_too_large`);
  redact ก่อนแล้วจึงตัดรายการใน list ให้เหลือไม่เกิน 100 KiB พร้อม `truncated`,
  `items_returned`, `items_total` (ถ้าตัด list ไม่ได้จึงคืน `preview` ข้อความที่ redact แล้ว)
- tool annotation ของ `call_cell` เป็น `destructiveHint: true` เพราะ PUT/PATCH เขียนทับได้
- token ไม่ออกใน output: ค่า token ถูก redact จากทุก string, key ที่ชื่อคล้าย
  token/authorization ถูกแทนด้วย `[redacted]` และ error ของ fetch ไม่ถูกส่งต่อ
- `MCP_READONLY = "1"` ใน `[vars]` จำกัด `call_cell` ให้ GET อย่างเดียว
- ถ้ายังไม่มี `EMPIRE_OWNER_MCP_TOKEN` (ก่อน rotation job รอบแรก) `call_cell`
  ตอบ `not_configured` โดยไม่เรียก cell; `describe_cell` ยังใช้ได้เพราะ
  `/openapi.json` เป็นสาธารณะ
- Token `owner-mcp` หมุนทุกสัปดาห์โดย hosted rotation job ที่ push เข้า Worker
  ตรง ๆ; `manage.py deploy` ส่งต่อเฉพาะเมื่อ Infisical `/empire-platform` มี
  `EMPIRE_AUTOMATION_TOKEN_OWNER_MCP` ไม่เช่นนั้นข้าม (ไม่ลบค่าที่ job push ไว้)

## การยืนยันตัวตนและ client

เก็บ `SOLO_MCP_REMOTE_TOKEN` ใน Infisical `/mcp` เท่านั้น Worker รับเพียง
SHA-256 hash ใน binding `MCP_TOKEN_SHA256` ข้อมูล discovery ไม่มี secret
`PUBLIC_ORIGIN` ต้องตรงกับ origin ที่ deploy; browser Origin ถูกปฏิเสธหาก
ไม่ได้ allowlist เครื่องมืออ่านข้อมูลต้องมี upstream token ที่ service นั้น
ยอมรับ จึงต้องทดสอบ read endpoint เพิ่มจาก public health

Codex ใช้ `launch.py` และ `bridge.mjs` เป็นตัวเชื่อม protocol ที่ดึง token จาก
Infisical เมื่อเริ่ม client ไม่มี `npx` และไม่มี token ฝังใน config งานและข้อมูล
อยู่บน hosted APIs เครื่องใหม่ต้องติดตั้ง package นี้และยืนยันตัวตน Infisical
ครั้งแรก หลังจากนั้นใช้ config เดิมได้จนกว่าสิทธิ์ของ secret manager จะหมดอายุ
หาก session หมดอายุยังต้อง login secret manager ใหม่; ไม่อ้างว่า auth ไม่มีวัน
หมดอายุ Client ที่รองรับ HTTPS โดยตรงใช้ endpoint `/mcp` กับ Bearer token จาก
secret manager ของ client ได้

## ตรวจและ deploy

```bash
npm ci
npm test
npm run typecheck
npm run build
python3 tests/manage_test.py
python3 manage.py status
python3 manage.py bootstrap
python3 manage.py deploy
python3 manage.py configure --endpoint https://solo-empire-mcp-remote.bookchaowalit.workers.dev/mcp
```

`status` ตรวจ provider และพิมพ์ชื่อ plan/สถานะโดยไม่เปิดเผยค่า secret
`bootstrap` สร้าง key เฉพาะเมื่อยืนยันได้ว่าไม่มีอยู่ และบันทึกใน Infisical
พร้อม readback ก่อนนำไปใช้ `deploy` ใช้ Cloudflare account/token ผ่าน runtime
resolver; secrets ส่งให้ Wrangler ผ่าน stdin ไม่ผ่าน command arguments
deploy แรกยังตอบ `503` จนกว่าจะมี auth hash บริการนี้ไม่มี storage binding,
cron หรือการ provision VPS และไม่เปลี่ยน service เดิม

Upstream credentials ที่ยังอ่านไม่ได้จะแสดง `not_configured` ไม่มีการสมมติว่า
public health `200` ยืนยันการเข้าถึงข้อมูล เครื่องมือรอได้สูงสุด 15 วินาทีต่อ
upstream จำกัด input 64 KiB และ output 512 KiB ไม่ติดตาม redirect และไม่คืน
error body ของ provider

การตรวจ URL จริงต้องครอบคลุมไม่มี token `401`, SDK initialize/list/call,
client ใหม่ที่ URL เดิม และการอ่าน upstream ที่มี token บันทึกผลเฉพาะ metadata
การสังเกตความพร้อมต่อเนื่อง 24 ชั่วโมงต้องมีหลักฐานแยกจาก smoke test รอบเดียว

Rollback: ปิด client entry `solo-empire-remote` และย้อน Worker version ของ
`solo-empire-mcp-remote` ผ่าน Cloudflare deployment history การ rollback ไม่
ต้องเปลี่ยน database หรือ service ของ upstream


## Sentry

`src/sentry.ts` เป็นสำเนาของ `~/work/b-tier-b/sentry-ref/sentry.ts` (repo นี้เป็นเจ้าของสำเนาเอง)
ปรับสำหรับ Worker: `withSentry` ทำงานเฉพาะเมื่อมี secret `SENTRY_DSN`; ถ้าไม่มีเป็น no-op
และพฤติกรรมเหมือนเดิม ส่งเฉพาะ error (ไม่มี tracing, breadcrumbs, trace header ไปยัง cell)
`beforeSend` ลบ request (รวม header `Authorization`), `extra`, user และ context ที่ไม่ใช่ platform
และ redact bearer token/credential ใน message; ไม่แนบ tool arguments ตั้ง DSN ด้วย
`wrangler secret put SENTRY_DSN` (org `personal-yu0`) เทสต์: `tests/sentry.test.ts`,
`tests/sentry-worker.test.ts`

## ที่มา / การย้าย

ย้ายมาจาก `solo-empire/infra/mcp-remote/` (2026-10-11) พร้อมประวัติ git. Worker ที่ deploy แล้ว: `solo-empire-mcp-remote` บน Cloudflare Workers (`wrangler.toml` อยู่ที่ root ของ repo นี้; deploy ผ่าน `python3 manage.py deploy` เท่านั้น).

`manage.py` และ `launch.py` ใช้ `vendor/secret_resolver.py` (สำเนาใน repo นี้ ไม่ต้องพึ่ง checkout อื่น).
ถ้า MCP client ตั้งค่าไว้ที่ `infra/mcp-remote/launch.py` ต้องแก้เป็น path ของ repo นี้ (`<clone>/launch.py`).
