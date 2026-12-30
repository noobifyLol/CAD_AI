# CAD AI: complete documentation and project history

This is the full record of the project: how it started, every major design it went through, which AI models it used and why each was replaced, the problems that shaped it, and how it works today.

For using and running the current version, start with the [README](../README.md) and the [plain-language guide](GUIDE.md). This document is the long version, and the place where the older designs (the Groq-only pipeline, the learning loop, the multi-key orchestrator) are now explained, since they no longer describe the running code.

**Contents**

1. [At a glance](#1-at-a-glance)
2. [How it works today](#2-how-it-works-today)
3. [Timeline](#3-timeline)
4. [Then and now, in pictures](#4-then-and-now-in-pictures)
5. [AI models over time](#5-ai-models-over-time)
6. [Past designs in detail](#6-past-designs-in-detail)
7. [Problems that shaped the project](#7-problems-that-shaped-the-project)
8. [Sources for this document](#8-sources-for-this-document)

---

## 1. At a glance

| | |
| --- | --- |
| Started | April 9, 2026 (first entry in the development log) |
| First commit in this repository | May 2, 2026 ("Initial clean commit") |
| Commits through December 28, 2026 | 213, from two accounts of the same author (Mid, and Noobifiy on GitHub) |
| Languages over time | C++ (April 2026), then JavaScript on Node.js, with Python for the test builds and dataset tools |
| Live site | https://cad-ai-0o9s.onrender.com (Render, free plan) |
| Goal | Turn a plain-English description into an Onshape custom feature (FeatureScript) that builds, with its sizes as editable parameters |

The project went through four big shifts:

1. **Editing Onshape documents from outside (April).** A C++ program on the author's computer read prompts out of an Onshape document and wrote geometry back through Onshape's API.
2. **A website that writes FeatureScript (May).** The user copies the code into Onshape. The work became prompt design and machine learning: a Supabase memory, a small neural reranker, several Groq keys working on one request.
3. **Check everything before returning it (October and November).** Every attempt is test-built offline, inspected for design mistakes and sent back to the AI with specific notes. Real dataset parts replaced hand-written templates.
4. **Datasets first, inside Onshape (December).** The AI picks from hand-checked examples, standard parts and the DeepCAD library before writing anything new, and a CAD AI panel runs inside Onshape's Part Studios.

### Every version, one line each

| Version | When | How a part got made | What it taught |
| --- | --- | --- | --- |
| 1. C++ bridge | April 9 to 20 | A C++ program on the author's computer called the AI and built features in the document through Onshape's API (API keys, HMAC) | Hand-built API requests fail in many small ways, and a program on a home computer cannot serve other people |
| 2. JavaScript relay | April 20 to May 1 | A Node server polled a Variable Studio for prompts (OAuth) and wrote FeatureScript back into the user's Feature Studio | Prompts kept inside a file the AI rewrites get lost; the AI's code rarely built |
| 3. Website | May 2 to 8 | The user types on the website and copies the FeatureScript into Onshape; templates for simple shapes | Copy and paste avoids API limits; templates do not cover real requests |
| 4. Learning loop | May 9 to 22 | The AI writes the code with context from a Supabase memory ranked by a small neural network, which learns from feedback | Feedback picks better context, but the code still fails in Onshape |
| 5. Groq first, many keys | May 23 to September | Several Groq keys per request: understand, gather, write candidates, judge, repair, simplify | A static checker cannot tell whether code builds or makes the right shape |
| 6. Test-build loop | October | Every attempt test-built offline (FS-Lite, then the simulator), errors fed back with the failing line | Building the code is the only real check |
| 7. Real parts and design checks | November | Free providers in front of Groq, design checks on the built part, dataset references, exact standard parts, an involute gear generator | Real designs beat the AI's guesses for named parts |
| 8. Datasets first, inside Onshape | December | The AI chooses from the datasets first, a plan compiler for new parts, exact stated sizes, the Onshape panel with Copy code or one-click add | The current version (section 2) |

---

## 2. How it works today

A request goes through these steps (most of it in [ai.js](../ai.js)):

1. **Read the prompt.** Sizes, counts, angles and the kind of object ([promptDimensions.js](../promptDimensions.js)).
2. **Exact matches first.** A plain request that names a standard part ("a hex nut", "a crankshaft") returns a converted BenchCAD or ai-cad part, scaled to any size the prompt gives. A plain request for a hand-checked example ("a vase") returns that example. Spur gears go to an involute gear generator.
3. **The AI chooses from the datasets.** It is shown the closest hand-checked examples, standard parts and DeepCAD parts and says whether one fits exactly or closely. An exact fit is returned; a close fit is kept as the backup.
4. **Write, test, fix.** Either a typed build plan that a compiler turns into FeatureScript (for new or detailed parts), or FeatureScript written directly with a worked example (for parts with a close example). Each attempt is cleaned up automatically, test-built twice (FS-Lite and a simulator that runs Onshape's own standard library), and checked for design mistakes: loose pieces, cuts that remove nothing, sealed containers, missing holes, a stated size or tilt not met, dialog sizes that do nothing. Problems go back to the AI, up to 6 rounds.
5. **Exact sizes.** Dialog sizes within 6 % of a size the prompt states are set to exactly that size.
6. **Backups.** If the AI's part still has a problem, the close dataset pick or a hand-checked example of the same object is returned, with a note saying so. Code that is known not to build is never returned.

The result reaches Onshape in one of three ways: copy and paste into a Feature Studio, **Send to Onshape** on the website, or the **CAD AI panel** inside a Part Studio.

---

## 3. Timeline

### April 2026: connecting to Onshape from C++

**April 9.** The project starts as an Onshape FeatureScript project. The first job is connecting Onshape to a coding environment, using Onshape developer API keys with a Base64 encoder and HMAC-SHA256 signed requests.

The first plan was a "hybrid controller": an external "brain" (a C++ program calling an AI such as Gemini or OpenAI) that writes a JSON specification of the geometry, Onshape's API as the "nerve system" updating variables in a Variable Studio, and a FeatureScript wrapper as the "muscle" that builds geometry from those variables. Three requirements shaped the refined version: it must not be blocked on the school network, it should be a FeatureScript anyone on Onshape can use, and the C++ program should not have to run all the time.

That led to the **mailbox design** ([section 5.1](#61-the-c-bridge-and-the-variable-studio-mailbox-april-2026)): a FeatureScript with a text box writes the prompt into a document variable, the C++ program polls for changes, calls the AI and writes the answer back.

**April 13 to 16.** Editing an Onshape document from VS Code. The errors came in stages:

| Error | Cause | Fix |
| --- | --- | --- |
| 400 | Raw FeatureScript posted to `/features` as if it were a published feature | That endpoint only instantiates existing features |
| 403 | HMAC signature built with different content types for GET and POST | Switched to Basic auth (base64 of access key and secret) |
| 404 | Invented path prefix `/api/v10/variablestudios/` | The real endpoint is `/api/variables/` |
| 400 | Variables wrapped in an object | Onshape expects a bare JSON array |
| 500 | Hand-built variable objects missing internal fields | GET the variables first, change them in place, POST them back |

**April 18.** Feature edits (a box sketch, an extrude, a cut) all came back "Error processing json". The cause was a `typeName` and `message` wrapper around every feature; Onshape's documentation uses a flat format. The same day the full design was mapped out (a relay Variable Studio, a C++ bridge on a PC or server, polling every 3 seconds), and the author decided to use **OAuth instead of API keys**. A website that asks users to paste their API keys was rejected as a security risk. The fallback idea, written down that day, was the one the project eventually took: an AI that writes FeatureScript, which the user copies into Onshape.

**April 19 to 20.** The C++ version was finished: `connector.fs` (the Build button that writes to the Variable Studio), `main.cpp` (polling), `oauth_handler.cpp`, `ai_logic.cpp` (now calling **Groq** models) and a `.env` file, built with OpenSSL and vcpkg into `cad_ai.exe`. It only ran on the author's computer, so to put it in the cloud the project **moved to JavaScript** (Express server, `auth.js`, `ai.js` with the Groq SDK, `onshape.js`).

**April 21.** The JavaScript server got 401 errors: it was still signing requests with HMAC, which is for API keys, not OAuth. After fixing that and the `.env` file, the server detected prompts sent from the Onshape document. The structure: an `AI_CAD` FeatureScript with a prompt box and a Connect button writing `#AI_Prompt` and `#AI_Status`, and a server that polls the Variable Studio, calls Groq and writes FeatureScript back. The author also found the API calls that read sketches, features and tessellated faces, for giving the AI more context.

**April 22.** The "AI Architect Relay" feature worked end to end: change detected, prompt pulled, AI called, Feature Studio written, sync successful.

**April 26.** A new pipeline: optional vision (describe an attached image), a planner (break the request into ordered CAD operations), a coder (turn the plan into FeatureScript), posted back to the same Feature Studio. The author also learned how to publish features so others can use them. Bugs found: two `export` blocks in one file, `opBox` called with named arguments, and a re-trigger that stopped firing when Onshape rejected a write.

**April 27.** More failures: the prompt comment was lost when the AI's output started without a newline, `qOriginPlane` does not exist (the right call is `plane(WORLD_ORIGIN, Z_DIRECTION)`), and dialog parameters were written in the feature body instead of the `precondition` block. The conclusion: keeping the prompt inside a file the AI keeps overwriting is too fragile.

**April 30.** The AI kept generating code with missing parameters. The fix was teaching the model how FeatureScript works, inside its instructions (the model then was Groq's `llama-3.3-70b-versatile`).

### May 2026: a website, a memory and many Groq keys

**May 2.** The AI finally generates correct FeatureScript for basic 3D shapes; complex prompts still fail. With the Onshape connection done, the project became "a prompt engineering and ML project". The design changed again, because the relay approach needed API calls: the website (on Render) takes the prompt and returns the FeatureScript, and the user puts it into Onshape. The repository starts this day.

**May 3.** A working frontend and backend, not blocked on the school network, that generate gears and other basic shapes and analyze images. A Render deploy broke the same day because browser UI code had been pasted into `ai.js`, leaving `analyzeImage()` inside an unclosed function.

**May 4 to 8.** A "thinking" model, major fixes and cleanup.

**May 9 to 11.** The backend and frontend were connected to a **Supabase database** the AI reads from and learns from, with a small neural network for ranking (`adaptiveNetwork.js`) and CSV knowledge imports. On May 10 the author read the FeatureScript documentation against the code and found missing rules: named functions inside a feature body are not allowed (only lambdas), `skSolve` is required, `isLength` already carries units, features return nothing. On May 11 the knowledge tables were pruned and finalized. See [section 5.2](#62-the-learning-loop-and-the-neural-reranker-may-2026).

**May 12.** Notes on every file, and a redesign, because the AI was filling in templates instead of thinking about how to write the feature. `opCylinder` became auto-repaired.

**May 14.** Sign-in, history and the CSS were fixed.

**May 15 ("breakthrough").** The author found research CAD language models and the **DeepCAD** dataset to build the database from, and imported DeepCAD data. Groq's limits felt too small, so other providers were tried: DeepSeek (better reasoning and token use), OpenRouter and Ollama.

**May 16.** A long day of switching providers. DeepSeek was installed and wired in, but it ran on the local computer, which defeats a cloud site, so the project went **back to Groq**. The same day: more working templates, and a change to "AI only".

**May 17 to 19.** Groq model rotation, then **multiple keys**: several requests per prompt, each on its own Groq key, to get the best FeatureScript out of the free tier. The CAD-MLLM dataset was ingested. See [section 5.4](#64-multi-key-orchestration-may-2026).

**May 21 to 23.** Testing ways around blocks and the model's thinking, then the **May 23 restructure**: keyword routing removed, the model's own understanding used instead, files cleaned up, documentation rewritten. The stated goal: make the AI rely on its own thinking instead of templates, and use the Groq model's understanding instead of coding keywords and shape descriptions. See [section 5.5](#65-the-groq-first-architecture-may-23-2026).

### June to September 2026: quieter months

Cleanups through June. In July the FeatureScript cleanup pass was fixed in several places (a pull request merged on July 12, a cleanup on July 13, Claude-assisted fixes on July 23). On September 1 a false positive in the checker was fixed from GitHub.

### October 2026: test-build everything

**October 10.** A busy day:
- A script for **Modal**, with tricks to make the free credits last (skip shapes known to fail, cache results, a cheaper container).
- A fix for wrong shapes: Groq rejected large requests (error 413), and every attempt fell back to a wrong shape.
- An offline check for Onshape's "Cannot resolve entities" error.
- The DeepCAD part library added to Auto mode.
- A Render 502 fixed by loading the DeepCAD library lazily from a small index.

**October 15.** Three real Onshape failures caught offline: `[for]` list syntax, invented `ev*` functions, and a revolve axis through a circle's center.

**October 22.** Every candidate is **test-built locally** with FS-Lite (from onshape-fsgen) before anything else, and the test-build errors go back to the AI with the failing line and a hint. Loose pieces are connected, and wrong-object fallbacks stop.

**October 29.** The offline **FeatureScript simulator** (Onshape's own standard library running on the OpenCascade kernel) was added and fixed the features it found broken. Real dataset parts and AI results that build replaced hand-written templates. Revolves about the sketch normal are caught and fixed.

### November 2026: free providers, real datasets, standard parts

**November 2.** A modern look for the site and a keep-alive for the public site. A limit of 12 AI requests per visitor per 10 minutes. The simulator runs as a service on Modal for the public site. **Free AI providers in front of Groq**: Gemini, Cerebras, or any OpenAI-compatible API. Follow-up requests edit the current part. Live progress steps. Placeholder boxes are no longer returned, and too-simple parts get "too simple" feedback.

**November 15 to 16.** Build checks on the live site with no extra settings. Parts that build but are wrong are caught. Fixable slips no longer waste AI attempts. The test build is the judge. A one-command local setup (`npm run setup`).

**November 17.** The 42,000-part dataset became real reference designs for every request. **BenchCAD** (real named mechanical parts written as CadQuery) was added to the references. Groq requests were sized to fit under its limit.

**November 18.** The most common generation failures are fixed automatically.
- **Planning and checks:** plans are made with the larger model at real-world size, the built size is checked against the plan, and hole counts are checked.
- **Gemini handling:** a used-up daily quota pauses Gemini for an hour. When a configured Gemini model was retired, Gemini never answered on the live site, so the server now switches models automatically. For Gemini 3 the temperature stays at its default.
- **Failing providers:** busy errors are retried after 3 and 8 seconds, and three failures in a row pause a provider for 15 minutes.

**November 19.** A BenchCAD to FeatureScript converter (256 of 293 programs, all matching CadQuery). **Exact standard parts** start at 253 verified parts in 86 families and grow to 269 parts in 92 families with lofts, sweeps and tapered extrudes. Plain spur gears go straight to the involute gear generator. Tiny loose fragments (under 5 % of the volume) are removed. Plain names of hand-checked examples return the example directly.

### December 2026: plans, the Onshape app, datasets first

**December 1 to 2.**
- The simulator can hollow a whole body.
- Unused cutters are removed, and dataset parts that are one piece are preferred.
- Floating pieces are named, with how far to move them.
- Simple shapes come from tested templates, upright and at the prompt's sizes.

**December 5.**
- A hand-checked NEMA 17 L-bracket was built to a user's spec.
- A full new-part description is no longer taken as an edit.
- Groq keys that come back invalid are skipped and listed in the health check.
- Build plans got side and front planes, shells, fillets, cut-off plan recovery and much more.

**December 17.** Standard parts from the ai-cad example projects (Apache 2.0) and a stronger CadQuery converter. Code generation falls back to `gpt-oss-20b` before `qwen`.

**December 26.** The **Onshape app**: a CAD AI panel inside Part Studios, with each user connecting their own Onshape account through OAuth, plus Send to Onshape on the website. **The AI chooses the part from the datasets.** Every plan operation was checked on the Top, Front and Right planes against hand-worked volumes, and in a single real Onshape feature. Balls for heads and knobs (`kitSphere`), since Onshape's `fSphere` needs a vertex center. Standard parts are scaled to the asked size.

**December 28.** Fixes from tests on the live site:
- **Exact sizes:** "8 mm" is no longer 7.87 mm, and "a cube 20 mm" reads its size.
- **Dialog sizes:** sizes that do nothing go back to the AI.
- **Phone stands:** "80 mm wide" scales a phone stand's width, and a stated tilt must really be used in the part (the tilted BenchCAD phone stand).
- **Washers:** an M8 washer gets ISO proportions.
- **Loose pieces:** a part that comes out in loose pieces is replaced by a hand-checked example of the same object.
- **Speed:** test builds of the same code are kept, so one request does not run the same check six times.

---

## 4. Then and now, in pictures

Screenshots taken during the project, oldest first. Account names, emails and keys are blacked out. More pictures go in [images/history/](images/history/), named by date (`2026-04_...`, `2026-05_...`) so they sort in order.

### April 2026: driving Onshape from outside

The first attempts edited the Onshape document through the API from a C++ program. Most of them failed before anything was built.

![A Variable Studio with one variable, AI_BoxSize, written through the API](images/history/2026-04_variable_studio.png)
*An early write into Onshape from outside: a single length variable, `AI_BoxSize`, in a Variable Studio.*

![Onshape showing "Test Sketch did not regenerate properly: Cannot apply newSketch to Context, Id, and [map]"](images/history/2026-04_test_sketch_error.png)
*A sketch posted through the API that Onshape could not build.*

![A box sketch that is not fully defined, and a box and E cut feature with warnings](images/history/2026-04_box_sketch_and_e_cut_errors.png)
*"A box with a letter E cut into it", built feature by feature through the API: the sketch is not fully defined and the box and the cut fail.*

![An AI Cube feature that fails, with no parts](images/history/2026-04_ai_cube_fails.png)
*The "AI Cube": the AI's first sketch and extrude, with no part.*

![Onshape API usage: 34 of 2,500 requests for the year](images/history/2026-04_api_usage.png)
*Onshape allows 2,500 API calls a year on this plan, one reason the project stopped editing documents through the API.*

![The Onshape developer portal form for a new OAuth application named AI_Cad](images/history/2026-04_oauth_app_form.png)
*April 18: creating the first OAuth application, so users sign in instead of handing over API keys.*

![The AI_Cad_Architect OAuth application details page](images/history/2026-04_oauth_app_details.png)
*The first OAuth app, "AI_Cad_Architect", with a localhost callback.*

![A browser page reading "Authentication failed. Check terminal." after the OAuth redirect](images/history/2026-04_oauth_authentication_failed.png)
*The first OAuth sign-ins failed: the server was still signing requests the API-key way.*

![The AI Architect Relay feature with a prompt box, and the variable table showing AI_PROMPT, AI_RESULT WAITING and AI_STATUS PENDING](images/history/2026-04_relay_variables.png)
*The mailbox design working: the relay feature stores the prompt and sets `AI_STATUS` to PENDING for the bridge to pick up.*

![A cube in Onshape next to the relay prompt "Put an indented letter E in the front of this cube"](images/history/2026-04_cube_with_letter_e_prompt.png)
*Asking the relay for a change to an existing part: "Put an indented letter E in the front of this cube."*

![Groq's playground with Llama 4 Scout returning a go-kart chassis as JSON components](images/history/2026-04_groq_playground_go_kart.png)
*Trying Groq's Llama 4 Scout on a go-kart chassis in Groq's playground: fast, but it answered with a JSON list of cylinders, not CAD.*

![A Triangular Pyramid feature that fails, leaving only a triangle sketch](images/history/2026-04_triangular_pyramid_fails.png)
*A triangular pyramid that stopped at the sketch.*

![A rectangular frame built in a Part Studio, with a PW_AI feature in the feature list](images/history/2026-04_first_part_frame.png)
*One of the first real parts: a rectangular frame, with the project's early `PW_AI` feature in the list.*

### Late April 2026: the bridge works, the code does not

![A browser page reading "Authorized. Bridge is watching for prompt changes in inline mode."](images/history/2026-04-late_bridge_authorized.png)
*OAuth finally working: the bridge watching the document for new prompts.*

![FeatureScript for an AI Cube with the warning "Function opBox with 3 argument(s) not found"](images/history/2026-04-late_ai_cube_code_opbox_error.png)
*The code the AI wrote back: `opBox` with the wrong arguments and an extrude with made-up keys, the kind of mistake that later led to the automatic cleanup rules.*

![An AI Sketched Box feature that fails, with no parts](images/history/2026-04-late_ai_sketched_box_fails.png)
*The AI's "sketched box": no part.*

![VS Code with the Onshape sign-in page open and the CAD AI Bridge running in the terminal on localhost:3000](images/history/2026-05-01_vscode_bridge_and_oauth.png)
*May 1: the JavaScript "CAD AI Bridge" running locally (`/login`, `/status`, `/trigger`), signing in to Onshape.*

### May 2026: the website, the database and the provider hunt

![VS Code with server.js importing Supabase, AI.js, Auth.js, agent.js and learning.js](images/history/2026-05_vscode_server.png)
*The May server: Supabase memory, sign-in and the learning service, with documentation read from `old_and_docs/`.*

![Supabase's table editor showing cad_feedback_events rows: copied and bad signals with weights and notes such as "Only generated a cube when I asked for..."](images/history/2026-05-09_supabase_feedback_events.png)
*May 9: the learning database. Every copy and every "bad" rating became a weighted feedback event, often with a note on what went wrong.*

![Supabase's cad_generation_memory_matches table with score ranks, neural scores and feature vectors](images/history/2026-05-09_supabase_memory_matches.png)
*Which memory rows each generation used, with the reranker's score and the feature vector it scored.*

![Windows copying 605,533 items from Omni-CAD into the data folder](images/history/2026-05_omni_cad_copy.png)
*Importing the Omni-CAD dataset: 605,533 files.*

![The early dark-themed site generating "Create me a realistic carrot in CAD"](images/history/2026-05_site_carrot_generating.png)
*The first website, with a dark theme, generating "a realistic carrot".*

![The site generating "Create me a cube"](images/history/2026-05_site_cube_generating.png)

![A "Generation complete" popup with database save status, memory, docs and examples used, and the feedback "It didn't generate what I asked for"](images/history/2026-05-16_feedback_popup.png)
*May 16: the learning loop. Each result showed how many memory rows, docs and examples it used, and asked whether it was good. This one was not.*

![The site answering "Create me a triangle" with a generic 2 x 2 x 2 inch box feature](images/history/2026-05_triangle_comes_out_a_box.png)
*The common failure of that time: "a triangle" came back as a generic box called "Custom Feature".*

![Render environment variables for GROQ_API_KEY, OPENROUTER_API_KEY, OPENROUTER_MODEL and Supabase](images/history/2026-05_render_env_openrouter.png)
*May 15: adding OpenRouter next to Groq on Render.*

![OpenRouter's chat completions address returning a 404 Not Found](images/history/2026-05_openrouter_404.png)

![Render environment variables with OLLAMA_MODEL deepseek-r1, OLLAMA_URL localhost:11434 and OPENROUTER_MODEL deepseek/deepseek-r1](images/history/2026-05_render_env_deepseek.png)
*May 16: DeepSeek R1 through Ollama and OpenRouter.*

![The site's header reading "Ollama deepseek-r1 / OpenRouter deepseek/deepseek-r1 + Groq Vision"](images/history/2026-05_site_ollama_deepseek.png)

![A browser showing "Ollama is running" at localhost:11434](images/history/2026-05_ollama_running_locally.png)
*Ollama ran fine on the author's computer...*

![The live site's health check listing deepseek-r1 for every model role](images/history/2026-05_health_deepseek.png)

![The live site's Ollama test page reading "fetch failed"](images/history/2026-05_render_cannot_reach_ollama.png)
*...but the site on Render could not reach a model running on a home computer ("fetch failed"). That is why the project went back to Groq the same day.*

![The site with Groq's gpt-oss-120b answering "Create me a realistic carrot" with a generic box feature](images/history/2026-05_groq_carrot_comes_out_a_box.png)
*Back on Groq (`gpt-oss-120b`): "a realistic carrot" still came back as a box.*

![Groq's limits for Llama 4 Scout: 30 requests and 30K tokens per minute, 1K requests and 500K tokens per day](images/history/2026-05_groq_llama4_scout_limits.png)
*The free-tier limits that led to the multi-key design.*

### December 2026: finished parts

![Nine parts built by the current version: a round flange, a mounting plate, a tilted phone stand, a laptop stand, a spoked wheel, a bottle, a speaker, a NEMA 17 L-bracket and a crankshaft](images/finished_parts_dec_2026.png)
*Parts from the December 2026 version, each built as one solid by the simulator that runs Onshape's own standard library. The flange and the plate are from the live site with the prompt's exact sizes. The phone stand is the converted BenchCAD stand with its back tilted about 16 degrees. The laptop stand was set to 250 mm wide. The rest are hand-checked examples.*

![Eight parts built in a real Onshape Part Studio: a gear, a bolt circle flange, a spoked wheel, a mug, a knurled knob, a hex bolt, a bottle and a pen](images/onshape_parts.jpg)
*November 2026, in a real Onshape Part Studio: eight features, each one clean solid.*

![A TV on a stand with an Ethernet port, built in Onshape](images/tv_example.jpg)
*The hand-checked TV example, added after the AI kept burying the screen inside the bezel.*

---

## 5. AI models over time

### Models in use now (December 30, 2026)

From the live site's health check (`/health`) on December 30, 2026. All are free tiers.

| Job | Model | Provider |
| --- | --- | --- |
| Writing FeatureScript, repairing it, writing build plans, and choosing from the datasets | Gemini 2.5 Flash first; if Gemini is busy, paused or out of quota, Groq takes the call | Google (OpenAI-compatible API) |
| Writing and repairing FeatureScript (Groq side) | `openai/gpt-oss-120b`, falling back to `openai/gpt-oss-20b`, then `qwen/qwen3.8-27b` | Groq |
| Reading sizes and the design brief from the prompt | `openai/gpt-oss-120b`, with a rule-based reader ([promptDimensions.js](../promptDimensions.js)) when no AI answers | Groq |
| Quick extraction steps | `openai/gpt-oss-20b` | Groq |
| General text and the last fallback | `qwen/qwen3.8-27b` | Groq |
| Reading sketches and photos (Images tab) | `meta-llama/llama-4-scout-17b-16e-instruct` | Groq |
| Optional shape generator (DeepCAD model in the Generator menu) | Text2CAD, trained on DeepCAD | Runs on Modal |

The site uses 9 Groq keys (one per stage) and makes 3 candidates per request. None of these models decides on its own what is returned: every answer is test-built by the simulator (on Modal), design-checked and compared with the datasets first (section 2). Many requests never reach a model at all: exact standard parts, hand-checked examples and spur gears come straight from the datasets and the gear generator.

### How the models changed

| When | Model or provider | Used for | Why it changed |
| --- | --- | --- | --- |
| April 2026 (plan) | Gemini or OpenAI, called from C++ | Turning a prompt into geometry specs | Groq was chosen when the code was written |
| April 19 to May 2026 | Groq `llama-3.3-70b-versatile` | Writing and fixing FeatureScript | Too weak on FeatureScript without heavy instruction; replaced by larger Groq models |
| May 2026 | Groq vision model (`llama-4-scout`) | Reading sketches and photos | Still the vision model |
| May 15 to 16, 2026 | DeepSeek, OpenRouter, Ollama | Trying better reasoning and bigger limits than Groq's free tier | DeepSeek and Ollama run on the local computer, and the site has to run in the cloud, so the project went back to Groq |
| May 2026 onward | Groq `openai/gpt-oss-120b` (main), `qwen` (fallback), a fast model for extraction, up to 9 keys | Every stage, with model routing and one key per stage | Groq's free tier allows 8,000 tokens per minute, and large requests were rejected (413), which caused wrong-shape fallbacks |
| October 2026 onward | Text2CAD (trained on DeepCAD), optional | Predicting sketch and extrude steps, compiled to FeatureScript | Kept as an optional generator; it only makes sketch and extrude parts |
| November 2, 2026 onward | Gemini through its OpenAI-compatible API, in front of Groq | Generation, repair and planning | Several Gemini models were retired during the project; the server now switches to another Flash model on its own |
| December 17, 2026 | Groq `gpt-oss-20b` before `qwen` | Code-generation fallback | It did better than `qwen` on FeatureScript |

The lesson across all of these: no free model writes reliable FeatureScript on its own. What made the results reliable was the checking around the model (test builds, design checks, specific feedback) and real dataset parts to fall back on, not a better model.

---

## 6. Past designs in detail

These designs no longer describe the running code. They are kept here because each one taught something the current version relies on.

### 6.1 The C++ bridge and the Variable Studio mailbox (April 2026)

FeatureScript runs inside Onshape and cannot call out to an AI, and an outside program cannot call into FeatureScript. So both sides talked through a shared place in the document:

1. **The FeatureScript interface.** A feature with a text box ("What do you want to build?") and a "Send to AI Server" checkbox. It stored the prompt with `setVariable` (`AI_PROMPT`, `AI_STATUS = PENDING`, `AI_RESULT`).
2. **The C++ bridge.** A program on the author's computer that polled the document every few seconds (by microversion) for a changed prompt.
3. **The brain.** On a new prompt, the bridge called the AI.
4. **Writing back.** The bridge wrote the answer (coordinates, sizes or FeatureScript) into a Variable Studio or Feature Studio in the same document and set the status to DONE.

**Why it was retired:**
- It needed a program running all the time and API access to each user's document.
- Prompts stored in a file the AI rewrites kept getting lost.
- Publishing it for everyone would have meant handling everyone's API keys.

The idea of working inside the user's document came back in December as the Onshape app, which uses OAuth and Onshape's own panel instead of polling.

### 6.2 The learning loop and the neural reranker (May 2026)

The hosted model's weights cannot be changed, so the app "learned" by choosing better context for the next request:

1. `/generate` called `learning.fetchLearningContext(prompt)`. It searched the Supabase tables `cad_memory`, `cad_knowledge`, `shape_knowledge` and good earlier `generations`, plus local seed knowledge and local FeatureScript docs (chunked and scored against the prompt).
2. **The reranker** (`adaptiveNetwork.js`, hidden layers 14 x 10 x 6) scored each candidate row. Its inputs were keyword overlap, shape match, memory quality, source type, success and failure rate, usage, recency, whether the row had FeatureScript pattern text, and related failure notes. Its weights were saved in the Supabase table `cad_learning_state`.
3. The best rows went into the prompt as `DATABASE CONTEXT`, with matching documentation snippets under "FeatureScript documentation snippets to obey".
4. Each result was saved in `generations` with a timestamp.
5. **Feedback** changed each linked memory row's `quality_score` through the `record_cad_feedback` function:

   | Event | Change |
   | --- | --- |
   | good, helpful | +0.08 |
   | copied | +0.04 |
   | debug requested | -0.03 |
   | compile error, needs fix | -0.08 |
   | bad | -0.12 |

   The same feedback trained the reranker. The server also asked the AI to audit the database snapshot and save a new lesson.
6. The schema came from `supabase/migrations/20260505213000_adaptive_cad_memory.sql`, seeded by `npm run seed:knowledge` from `data/cadKnowledge.json` and the knowledge and pruning CSVs, and checked with `npm run db:learning-report`.

`learning.js`, `adaptiveNetwork.js` and the Supabase tables still exist and still provide reference rows. They stopped being the main source of quality once test builds and dataset parts took over, because a memory row can say how to do something, but only a build shows whether it worked.

### 6.3 Groq model routing (May 2026)

Instead of one model for every stage, settings chose a model per stage:

| Setting | Stage | Default then |
| --- | --- | --- |
| `GROQ_MODEL` | Main FeatureScript writer | `openai/gpt-oss-120b` |
| `GROQ_COMPLEX_MODEL` | Complex writing and debugging | Same as `GROQ_MODEL` |
| `GROQ_DIM_MODEL` | Reading sizes from the prompt | The complex model, so organic prompts ("a realistically shaped carrot") got the big model early |
| `GROQ_FAST_MODEL` | Simple extraction | A smaller fast model |
| `GROQ_FALLBACK_MODEL` | When the others hit rate limits | `qwen` |
| `GROQ_MAX_COMPLETION_TOKENS` | Longest answer allowed | Raised so long features were not cut off |

Two fixes from that time stuck: a cylinder with a bore went through a tested sketch path instead of the AI, and organic shapes needed multi-point spline profiles with a real revolve axis.

### 6.4 Multi-key orchestration (May 2026)

The free tier limits each key, so one request used up to nine Groq keys (`GROQ_API_KEY` to `GROQ_API_KEY9`, or a list in `GROQ_API_KEYS`). Each stage got its own key:

| Slot | Stage |
| --- | --- |
| k1 | Reading sizes and understanding the prompt |
| k2 | Gathering and summarizing reference context |
| k3 to k6 | Several detailed FeatureScript candidates in parallel |
| k7 | Judging the candidates and choosing one |
| k8 | Repair |
| k9 | A simplified version, or final packaging |

With fewer keys the stages ran one after another. The outcomes were labeled `multi_key_detailed`, `multi_key_repaired`, `multi_key_simplified`, `gear_template_fallback` and `recovery_failed`. The response carried an `orchestration` object listing the stages, the keys used, where the references came from, warnings and omissions. The site still sends that object today, and the key slots still exist. But the free providers in front of Groq and the build checks matter more now than the number of keys.

### 6.5 The Groq-first architecture (May 23, 2026)

After the May 23 restructure the design was:

- **Model first.** Groq was the main reasoning engine. Keywords and shape hints only helped find references; they no longer decided the route.
- **Three passes.** Understand the prompt, gather references (FeatureScript docs, memory rows, dataset rows), then generate several candidates, score them with the static checker, repair the best and, if that failed, ask for a simplified editable version.
- **No hard blocks.** "Hard blocked" answers stopped being normal.
- **One template left.** The only explicit template fallback was the spur gear.
- **The checker.** The static checker (`sanitizeFeatureScript`, `validateFeatureScript`, `hasFatalFeatureScriptPatterns`) caught repeated mistakes: missing `skSolve`, wrong extrude argument maps, wrong revolve axis types, invalid `evPlane` use, invented helpers, vectors built from lengths without dividing by `inch`, unsafe hole order, cut-off files and unstable whole-body fillets.
- **A failure corpus.** Bad generations went into `data/failureCorpus.jsonl` as regression cases.

**What it lacked:** a way to know whether code that passed the static checks actually built, and whether what it built was the right shape. A static checker cannot see a flange that comes out as a plain disc. That gap is what the October test builds and the later design checks filled.

---

## 7. Problems that shaped the project

| Problem | What it led to |
| --- | --- |
| Onshape's API rejected hand-built requests (HMAC, paths, payload shapes) | Learning Onshape's real formats; later, OAuth only, with no API keys from users |
| A program had to run on the author's computer | The move to JavaScript and a cloud website |
| The school network blocked tools | A self-hosted site on Render |
| Prompts stored inside files the AI rewrites got lost | Returning code to the user instead of editing their file |
| Free models write FeatureScript that looks right and fails | Automatic cleanup rules, then offline test builds, then design checks |
| Groq's free tier: 8,000 tokens per minute, 413 errors on big requests | Multiple keys, fitting prompts under the limit, free providers in front |
| Code that builds but is the wrong shape (a flange as a disc, a sealed mug) | Design checks on the built part, fed back to the AI |
| Free models kept getting retired or rate-limited | Automatic model switching, pausing failing providers, dataset backups |
| Everyday objects came out as plain blocks | Design briefs, the plan compiler, hand-checked examples, and the AI choosing from real datasets |
| Sizes drifted when the AI converted mm to inches | Snapping dialog sizes to the stated sizes |

---

## 8. Sources for this document

- **The development log** written during the project (`docs/documentation/doc.md` and `docs/documentation/errorlog.md`, kept on the author's computer and not in this repository). It covers April 9 to May 23, 2026 day by day.
- **The commit history** of this repository, May 2 to December 28, 2026 (`git log`).
- **The older design documents**, whose content now lives in section 6: the learning-loop write-up (removed from the repository in December 2026, still in its git history), and the multi-key orchestration and May 23 architecture notes (kept with the development log in `docs/documentation/old_design_docs/`).
- **Other people's FeatureScript** studied along the way, such as the [updated spur gear FeatureScript](https://forum.onshape.com/discussion/15700/updated-spur-gear-featurescript) on the Onshape forum and the Gear Lab feature, which showed what a good gear dialog looks like.
- **Screenshots** taken by the author from April to May 2026 (section 4), and renders made with the project's simulator in December 2026.
- **Tests on the live site and in a real Onshape document** in November and December 2026, summarized in the README's Results section.
