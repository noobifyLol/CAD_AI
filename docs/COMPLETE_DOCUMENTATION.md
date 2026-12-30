# CAD AI: the whole story

This is everything about the project in one place. How it started, every version it went through, which AI models I used and why I kept switching, what went wrong along the way, and how it works now.

If you just want to use it or run it, the [README](../README.md) and the [plain-language guide](GUIDE.md) are shorter. This is the long version. It's also where the old designs live now (the Groq-only pipeline, the learning loop, the nine-key setup), since none of them describe the code that runs today.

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
| Started | April 9, 2026 (the first entry in my development log) |
| First commit in this repository | May 2, 2026 ("Initial clean commit") |
| Commits through December 28, 2026 | 213, from my two accounts (Mid, and Noobifiy on GitHub) |
| Languages | C++ in April 2026, then JavaScript on Node.js, with Python for the test builds and dataset tools |
| Live site | https://cad-ai-0o9s.onrender.com (Render, free plan) |
| Goal | Type a plain-English description and get an Onshape custom feature (FeatureScript) that actually builds, with its sizes as editable parameters |

Looking back, the project changed direction four times:

1. **April: editing Onshape documents from outside.** A C++ program on my computer read prompts out of an Onshape document and wrote geometry back through Onshape's API.
2. **May: a website that writes FeatureScript.** You copy the code into Onshape yourself. Most of the work turned into prompt design and machine learning, with a Supabase memory, a small neural reranker, and several Groq keys working on one request.
3. **October and November: check everything before handing it back.** Every attempt gets test-built offline, checked for design mistakes, and sent back to the AI with specific notes. Real parts from datasets replaced my hand-written templates.
4. **December: datasets first, and a panel inside Onshape.** Before writing anything new, the AI picks from hand-checked examples, standard parts and the DeepCAD library. And there's now a CAD AI panel that runs right inside a Part Studio.

### Every version, one line each

| Version | When | How a part got made | What it taught me |
| --- | --- | --- | --- |
| 1. C++ bridge | April 9 to 20 | A C++ program on my computer called the AI and built features in the document through Onshape's API (API keys, HMAC) | Hand-built API requests break in a hundred small ways, and a program on my home computer can't serve anyone else |
| 2. JavaScript relay | April 20 to May 1 | A Node server watched a Variable Studio for prompts (OAuth) and wrote FeatureScript back into a Feature Studio | Prompts kept inside a file the AI keeps rewriting get lost, and the AI's code rarely built anyway |
| 3. Website | May 2 to 8 | Type on the website, copy the FeatureScript into Onshape, with templates for simple shapes | Copy and paste gets around API limits, but templates don't cover what people actually ask for |
| 4. Learning loop | May 9 to 22 | The AI wrote code with context pulled from a Supabase memory, ranked by a small neural network that learned from feedback | Better context helped a little, but the code still failed in Onshape |
| 5. Groq first, many keys | May 23 to September | Several Groq keys per request: understand, gather, write candidates, judge, repair, simplify | A static checker can't tell you whether code builds or makes the right shape |
| 6. Test-build loop | October | Every attempt test-built offline (FS-Lite, then the simulator), with the errors fed back along with the failing line | Actually building the code is the only check that means anything |
| 7. Real parts and design checks | November | Free providers in front of Groq, design checks on the built part, dataset references, exact standard parts, a real involute gear generator | For named parts, a real design beats the AI's guess every time |
| 8. Datasets first, inside Onshape | December | The AI picks from the datasets first, a plan compiler handles new parts, stated sizes come out exact, and the Onshape panel can copy the code or add it in one click | This is the current version (section 2) |

---

## 2. How it works today

Here's what happens to a request (most of it lives in [ai.js](../ai.js)):

1. **Read the prompt.** Pull out sizes, counts, angles and what kind of object it is ([promptDimensions.js](../promptDimensions.js)).
2. **Check for an exact match.** If you ask plainly for a standard part ("a hex nut", "a crankshaft"), you get a converted BenchCAD or ai-cad part, scaled to whatever size you gave. If you ask for something I've already hand-checked ("a vase"), you get that. Spur gears go to the involute gear generator.
3. **Let the AI choose from the datasets.** It sees the closest hand-checked examples, standard parts and DeepCAD parts, and says whether one fits exactly or just closely. An exact fit goes straight back to you. A close fit gets saved as the backup.
4. **Write, test, fix.** For new or detailed parts, the AI writes a typed build plan and a compiler turns it into FeatureScript. For parts with a close example, it writes FeatureScript directly, using that example as a guide. Every attempt gets cleaned up automatically, test-built twice (once in FS-Lite, once in a simulator running Onshape's own standard library), and checked for design mistakes: loose pieces, cuts that remove nothing, sealed containers, missing holes, a stated size or tilt that isn't there, dialog sizes that don't do anything. Whatever's wrong goes back to the AI, for up to 6 rounds.
5. **Make the sizes exact.** If a dialog size is within 6 % of a size you typed, it gets set to exactly what you typed.
6. **Fall back if needed.** If the AI's part still has a problem, you get the close dataset pick or a hand-checked example of the same thing, with a note saying so. Code that's known not to build never goes out.

You can get the result into Onshape three ways: copy and paste it into a Feature Studio, press **Send to Onshape** on the website, or use the **CAD AI panel** inside a Part Studio.

---

## 3. Timeline

### April 2026: connecting to Onshape from C++

**April 9.** I started this as an Onshape FeatureScript project. The first job was just getting Onshape talking to a coding environment, using Onshape developer API keys, a Base64 encoder and HMAC-SHA256 signed requests.

My first plan was a "hybrid controller". An outside "brain" (a C++ program calling an AI like Gemini or OpenAI) would write a JSON description of the geometry. Onshape's API would be the "nerve system", updating variables in a Variable Studio. And a FeatureScript wrapper would be the "muscle" that built geometry from those variables. Three things shaped the next version: it couldn't get blocked on the school network, it should be a FeatureScript anyone on Onshape could use, and the C++ program shouldn't have to run all the time.

That turned into the **mailbox design** ([section 6.1](#61-the-c-bridge-and-the-variable-studio-mailbox-april-2026)). A FeatureScript with a text box writes your prompt into a document variable, the C++ program keeps checking for changes, calls the AI, and writes the answer back.

**April 13 to 16.** Editing an Onshape document from VS Code. The errors came one after another:

| Error | Cause | Fix |
| --- | --- | --- |
| 400 | I posted raw FeatureScript to `/features` as if it were a published feature | That endpoint only adds features that already exist |
| 403 | The HMAC signature used different content types for GET and POST | Switched to Basic auth (base64 of the access key and secret) |
| 404 | A made-up path, `/api/v10/variablestudios/` | The real endpoint is `/api/variables/` |
| 400 | Variables wrapped in an object | Onshape wants a bare JSON array |
| 500 | Hand-built variable objects were missing internal fields | GET the variables first, change them in place, POST them back |

**April 18.** Every feature edit I tried (a box sketch, an extrude, a cut) came back with "Error processing json". I'd wrapped every feature in a `typeName` and `message` object, but Onshape's docs use a flat format. The same day I mapped out the whole design (a relay Variable Studio, a C++ bridge on a PC or server, checking every 3 seconds) and decided to go with **OAuth instead of API keys**. I didn't want a website that asks people to paste in their API keys. That's a security risk. I also wrote down a backup idea that day, and it's the one the project ended up taking: an AI that writes FeatureScript and you copy it into Onshape yourself.

**April 19 to 20.** I finished the C++ version: `connector.fs` (the Build button that writes to the Variable Studio), `main.cpp` (the polling loop), `oauth_handler.cpp`, `ai_logic.cpp` (now calling **Groq** models) and a `.env` file, all built with OpenSSL and vcpkg into `cad_ai.exe`. But it only ran on my computer. To get it into the cloud I **moved everything to JavaScript** (an Express server, `auth.js`, `ai.js` with the Groq SDK, `onshape.js`).

**April 21.** The JavaScript server kept getting 401 errors. It was still signing requests with HMAC, which is only for API keys, not OAuth. Once I fixed that and the `.env` file, the server finally saw prompts coming from the Onshape document. The setup was an `AI_CAD` FeatureScript with a prompt box and a Connect button that wrote `#AI_Prompt` and `#AI_Status`, plus a server that watched the Variable Studio, called Groq, and wrote FeatureScript back. I also found the API calls for reading sketches, features and tessellated faces, so I could give the AI more context.

**April 22.** The "AI Architect Relay" feature worked end to end for the first time. Change detected, prompt pulled, AI called, Feature Studio written, sync successful.

**April 26.** I built a new pipeline. An optional vision step described an attached image, a planner broke the request into ordered CAD steps, and a coder turned the plan into FeatureScript and posted it back to the same Feature Studio. I also figured out how to publish features so other people could use them. Bugs I hit: two `export` blocks in one file, `opBox` called with named arguments, and a trigger that stopped firing whenever Onshape rejected a write.

**April 27.** More failures. The prompt comment disappeared whenever the AI's output didn't start with a newline. `qOriginPlane` doesn't exist (the right call is `plane(WORLD_ORIGIN, Z_DIRECTION)`). Dialog parameters ended up in the feature body instead of the `precondition` block. That's when I decided keeping the prompt inside a file the AI keeps overwriting was just too fragile.

**April 30.** The AI kept writing code with missing parameters. What fixed it was teaching the model how FeatureScript works right inside its instructions. The model back then was Groq's `llama-3.3-70b-versatile`.

### May 2026: a website, a memory and many Groq keys

**May 2.** The AI finally wrote correct FeatureScript for basic 3D shapes. Anything complicated still failed. With the Onshape connection done, it really became a prompt engineering and ML project. The design changed again too, because the relay needed API calls. Now the website (on Render) takes your prompt and gives back FeatureScript, and you put it into Onshape yourself. This repository starts on this day.

**May 3.** I had a working frontend and backend that weren't blocked on the school network. It could make gears and other basic shapes and look at images. A Render deploy broke the same day because I'd accidentally pasted browser code into `ai.js`, which left `analyzeImage()` inside a function that never closed.

**May 4 to 8.** Added a "thinking" model, lots of fixes and cleanup.

**May 9 to 11.** I hooked the backend and frontend up to a **Supabase database** the AI could read from and learn from, with a small neural network for ranking (`adaptiveNetwork.js`) and CSV knowledge imports. On May 10 I went through the FeatureScript documentation line by line against my code and found rules I'd been missing. You can't define named functions inside a feature body (only lambdas). You need `skSolve`. `isLength` already carries units. Features don't return anything. On May 11 I pruned the knowledge tables down and finalized them. More in [section 6.2](#62-the-learning-loop-and-the-neural-reranker-may-2026).

**May 12.** I wrote notes on every file and redesigned things, because the AI was just filling in templates instead of actually thinking through how to write the feature. `opCylinder` got auto-repaired.

**May 14.** Fixed sign-in, history and the CSS.

**May 15 (the "breakthrough").** I found research CAD language models and the **DeepCAD** dataset to build the database from, and imported the DeepCAD data. Groq's limits felt way too small, so I tried other providers: DeepSeek (better reasoning, better token use), OpenRouter and Ollama.

**May 16.** A long day of switching providers. I got DeepSeek installed and wired in, but it ran on my own computer, which makes no sense for a site that lives in the cloud. So I went **back to Groq**. Same day: more working templates, and a switch to "AI only".

**May 17 to 19.** First I rotated between Groq models, then moved to **multiple keys**. Each prompt sent several requests, each on its own Groq key, to squeeze the best FeatureScript out of the free tier. I also pulled in the CAD-MLLM dataset. More in [section 6.4](#64-multi-key-orchestration-may-2026).

**May 21 to 23.** I tested ways around the blocks and played with how the model thinks, then did the **May 23 restructure**. I ripped out keyword routing and let the model's own understanding drive things, cleaned up the files, and rewrote the documentation. My goal was to get the AI relying on its own thinking instead of templates, instead of me hard-coding keywords and shape descriptions. More in [section 6.5](#65-the-groq-first-architecture-may-23-2026).

### June to September 2026: quieter months

Mostly cleanup through June. In July I fixed the FeatureScript cleanup pass in a few places (a pull request merged on July 12, a cleanup on July 13, and more fixes with Claude's help on July 23). On September 1 I fixed a false alarm in the checker straight from GitHub.

### October 2026: test-build everything

**October 10.** A busy day:
- A script for **Modal**, with tricks to stretch the free credits (skip shapes I already knew would fail, cache results, use a cheaper container).
- A fix for wrong shapes. Groq was rejecting large requests (error 413), so every single attempt fell back to a wrong shape.
- An offline check for Onshape's "Cannot resolve entities" error.
- The DeepCAD part library added to Auto mode.
- A Render 502 fixed by loading the DeepCAD library only when needed, from a small index.

**October 15.** Caught three real Onshape failures offline: `[for]` list syntax, made-up `ev*` functions, and a revolve axis running through a circle's center.

**October 22.** From here on, every candidate gets **test-built locally** with FS-Lite (from onshape-fsgen) before anything else, and the errors go back to the AI with the failing line and a hint. Loose pieces get connected, and the site stopped falling back to the wrong object.

**October 29.** I added the offline **FeatureScript simulator**, which runs Onshape's own standard library on the OpenCascade kernel, and fixed the features it caught as broken. Real dataset parts and AI results that actually build replaced my hand-written templates. Revolves around the sketch normal get caught and fixed.

### November 2026: free providers, real datasets, standard parts

**November 2.** A modern look for the site and a keep-alive so the public site doesn't fall asleep. A limit of 12 AI requests per visitor every 10 minutes. The simulator runs as a service on Modal for the public site. **Free AI providers in front of Groq**: Gemini, Cerebras, or anything with an OpenAI-compatible API. Follow-up requests now edit the part you already have. Live progress steps. No more placeholder boxes, and parts that are too simple get sent back with "too simple".

**November 15 to 16.** Build checks on the live site with no extra setup. Parts that build but are wrong get caught. Small slips that can be fixed automatically don't burn an AI attempt anymore. The test build has the final say. And a one-command local setup (`npm run setup`).

**November 17.** The 42,000-part dataset became real reference designs for every request. I added **BenchCAD** (real named mechanical parts written in CadQuery) to the references, and sized Groq requests to fit under its limit.

**November 18.** The most common generation failures now get fixed automatically.
- **Planning and checks:** the bigger model makes the plan at real-world size, the built size gets checked against the plan, and hole counts get checked.
- **Gemini:** when the daily quota runs out, Gemini gets paused for an hour. One of my Gemini models got retired and Gemini just silently never answered on the live site, so now the server switches models on its own. For Gemini 3 the temperature stays at its default.
- **Providers that keep failing:** busy errors get retried after 3 and then 8 seconds, and three failures in a row pause that provider for 15 minutes.

**November 19.** A BenchCAD to FeatureScript converter (256 of 293 programs, all matching the CadQuery originals). **Exact standard parts** started at 253 verified parts in 86 families and grew to 269 parts in 92 families, with lofts, sweeps and tapered extrudes. Plain spur gears go straight to the gear generator. Tiny loose fragments (under 5 % of the volume) get removed. Asking for a hand-checked example by name gives you that example directly.

### December 2026: plans, the Onshape app, datasets first

**December 1 to 2.**
- The simulator can hollow out a whole body.
- Unused cutters get removed, and dataset parts that are one piece get picked first.
- Floating pieces get named, along with how far they need to move.
- Simple shapes come from tested templates, standing upright, at the sizes you asked for.

**December 5.**
- I hand-built a NEMA 17 L-bracket to a user's spec.
- A full description of a new part no longer gets mistaken for an edit.
- Groq keys that come back invalid get skipped and listed in the health check.
- Build plans got side and front planes, shells, fillets, recovery for cut-off plans, and a lot more.

**December 17.** Standard parts from the ai-cad example projects (Apache 2.0) and a stronger CadQuery converter. Code generation now falls back to `gpt-oss-20b` before `qwen`.

**December 26.** The **Onshape app**: a CAD AI panel inside Part Studios, where each person connects their own Onshape account through OAuth, plus Send to Onshape on the website. **The AI now picks the part from the datasets.** I checked every plan operation on the Top, Front and Right planes against volumes I worked out by hand, and in a real Onshape feature. Balls for heads and knobs use `kitSphere`, because Onshape's `fSphere` needs a vertex for its center. Standard parts get scaled to the size you ask for.

**December 28.** Fixes from testing the live site:
- **Exact sizes:** "8 mm" isn't 7.87 mm anymore, and "a cube 20 mm" actually reads the 20.
- **Dialog sizes:** sizes that don't do anything get sent back to the AI.
- **Phone stands:** "80 mm wide" scales the stand's width, and if you ask for a tilt, the part really has to be tilted (it uses the tilted BenchCAD phone stand).
- **Washers:** an M8 washer gets ISO proportions.
- **Loose pieces:** a part that comes out in loose pieces gets swapped for a hand-checked example of the same thing.
- **Speed:** test builds of the same code get remembered, so one request doesn't run the same check six times.

---

## 4. Then and now, in pictures

Screenshots I took along the way, oldest first. Account names, emails and keys are blacked out. New pictures go in [images/history/](images/history/), with the date at the start of the name (`2026-04_...`, `2026-05_...`) so they stay in order.

### April 2026: driving Onshape from outside

My first tries edited the Onshape document through the API from a C++ program. Most of them failed before anything got built.

![A Variable Studio with one variable, AI_BoxSize, written through the API](images/history/2026-04_variable_studio.png)
*One of the first things I wrote into Onshape from outside: a single length variable, `AI_BoxSize`, in a Variable Studio.*

![Onshape showing "Test Sketch did not regenerate properly: Cannot apply newSketch to Context, Id, and [map]"](images/history/2026-04_test_sketch_error.png)
*A sketch I posted through the API that Onshape couldn't build.*

![A box sketch that is not fully defined, and a box and E cut feature with warnings](images/history/2026-04_box_sketch_and_e_cut_errors.png)
*"A box with a letter E cut into it", built one feature at a time through the API. The sketch isn't fully defined, and the box and the cut both fail.*

![An AI Cube feature that fails, with no parts](images/history/2026-04_ai_cube_fails.png)
*The "AI Cube": the AI's first sketch and extrude. No part.*

![Onshape API usage: 34 of 2,500 requests for the year](images/history/2026-04_api_usage.png)
*Onshape gives you 2,500 API calls a year on this plan. That's one reason I stopped editing documents through the API.*

![The Onshape developer portal form for a new OAuth application named AI_Cad](images/history/2026-04_oauth_app_form.png)
*April 18: making my first OAuth app, so people could sign in instead of handing over API keys.*

![The AI_Cad_Architect OAuth application details page](images/history/2026-04_oauth_app_details.png)
*The first OAuth app, "AI_Cad_Architect", with a localhost callback.*

![A browser page reading "Authentication failed. Check terminal." after the OAuth redirect](images/history/2026-04_oauth_authentication_failed.png)
*The first OAuth sign-ins failed, because the server was still signing requests the API-key way.*

![The AI Architect Relay feature with a prompt box, and the variable table showing AI_PROMPT, AI_RESULT WAITING and AI_STATUS PENDING](images/history/2026-04_relay_variables.png)
*The mailbox design working. The relay feature saves the prompt and sets `AI_STATUS` to PENDING for the bridge to pick up.*

![A cube in Onshape next to the relay prompt "Put an indented letter E in the front of this cube"](images/history/2026-04_cube_with_letter_e_prompt.png)
*Asking the relay to change a part that already exists: "Put an indented letter E in the front of this cube."*

![Groq's playground with Llama 4 Scout returning a go-kart chassis as JSON components](images/history/2026-04_groq_playground_go_kart.png)
*Trying Groq's Llama 4 Scout on a go-kart chassis in Groq's playground. Fast, but it gave back a JSON list of cylinders instead of CAD.*

![A Triangular Pyramid feature that fails, leaving only a triangle sketch](images/history/2026-04_triangular_pyramid_fails.png)
*A triangular pyramid that never made it past the sketch.*

![A rectangular frame built in a Part Studio, with a PW_AI feature in the feature list](images/history/2026-04_first_part_frame.png)
*One of the first real parts: a rectangular frame, with my early `PW_AI` feature in the list.*

### Late April 2026: the bridge works, the code doesn't

![A browser page reading "Authorized. Bridge is watching for prompt changes in inline mode."](images/history/2026-04-late_bridge_authorized.png)
*OAuth finally working, with the bridge watching the document for new prompts.*

![FeatureScript for an AI Cube with the warning "Function opBox with 3 argument(s) not found"](images/history/2026-04-late_ai_cube_code_opbox_error.png)
*What the AI wrote back: `opBox` with the wrong arguments and an extrude with made-up keys. Mistakes like this are why I later added the automatic cleanup rules.*

![An AI Sketched Box feature that fails, with no parts](images/history/2026-04-late_ai_sketched_box_fails.png)
*The AI's "sketched box". Still no part.*

![VS Code with the Onshape sign-in page open and the CAD AI Bridge running in the terminal on localhost:3000](images/history/2026-05-01_vscode_bridge_and_oauth.png)
*May 1: the JavaScript "CAD AI Bridge" running on my computer (`/login`, `/status`, `/trigger`) and signing in to Onshape.*

### May 2026: the website, the database and the provider hunt

![VS Code with server.js importing Supabase, AI.js, Auth.js, agent.js and learning.js](images/history/2026-05_vscode_server.png)
*The May server: Supabase memory, sign-in and the learning service, with documentation read from `old_and_docs/`.*

![Supabase's table editor showing cad_feedback_events rows: copied and bad signals with weights and notes such as "Only generated a cube when I asked for..."](images/history/2026-05-09_supabase_feedback_events.png)
*May 9: the learning database. Every copy and every "bad" rating turned into a weighted feedback event, usually with a note about what went wrong.*

![Supabase's cad_generation_memory_matches table with score ranks, neural scores and feature vectors](images/history/2026-05-09_supabase_memory_matches.png)
*Which memory rows each generation used, with the reranker's score and the feature vector it scored.*

![Windows copying 605,533 items from Omni-CAD into the data folder](images/history/2026-05_omni_cad_copy.png)
*Importing the Omni-CAD dataset: 605,533 files.*

![The early dark-themed site generating "Create me a realistic carrot in CAD"](images/history/2026-05_site_carrot_generating.png)
*The first version of the website, dark theme, working on "a realistic carrot".*

![The site generating "Create me a cube"](images/history/2026-05_site_cube_generating.png)

![A "Generation complete" popup with database save status, memory, docs and examples used, and the feedback "It didn't generate what I asked for"](images/history/2026-05-16_feedback_popup.png)
*May 16: the learning loop. Each result showed how many memory rows, docs and examples it used, and asked if it was any good. This one wasn't.*

![The site answering "Create me a triangle" with a generic 2 x 2 x 2 inch box feature](images/history/2026-05_triangle_comes_out_a_box.png)
*The classic failure back then: ask for "a triangle", get a generic box called "Custom Feature".*

![Render environment variables for GROQ_API_KEY, OPENROUTER_API_KEY, OPENROUTER_MODEL and Supabase](images/history/2026-05_render_env_openrouter.png)
*May 15: adding OpenRouter next to Groq on Render.*

![OpenRouter's chat completions address returning a 404 Not Found](images/history/2026-05_openrouter_404.png)

![Render environment variables with OLLAMA_MODEL deepseek-r1, OLLAMA_URL localhost:11434 and OPENROUTER_MODEL deepseek/deepseek-r1](images/history/2026-05_render_env_deepseek.png)
*May 16: DeepSeek R1 through Ollama and OpenRouter.*

![The site's header reading "Ollama deepseek-r1 / OpenRouter deepseek/deepseek-r1 + Groq Vision"](images/history/2026-05_site_ollama_deepseek.png)

![A browser showing "Ollama is running" at localhost:11434](images/history/2026-05_ollama_running_locally.png)
*Ollama ran fine on my computer...*

![The live site's health check listing deepseek-r1 for every model role](images/history/2026-05_health_deepseek.png)

![The live site's Ollama test page reading "fetch failed"](images/history/2026-05_render_cannot_reach_ollama.png)
*...but the site on Render couldn't reach a model running on my home computer ("fetch failed"). That's why I went back to Groq the same day.*

![The site with Groq's gpt-oss-120b answering "Create me a realistic carrot" with a generic box feature](images/history/2026-05_groq_carrot_comes_out_a_box.png)
*Back on Groq (`gpt-oss-120b`), and "a realistic carrot" still came out as a box.*

![Groq's limits for Llama 4 Scout: 30 requests and 30K tokens per minute, 1K requests and 500K tokens per day](images/history/2026-05_groq_llama4_scout_limits.png)
*The free-tier limits that pushed me toward using several keys at once.*

### December 2026: finished parts

![Nine parts built by the current version: a round flange, a mounting plate, a tilted phone stand, a laptop stand, a spoked wheel, a bottle, a speaker, a NEMA 17 L-bracket and a crankshaft](images/finished_parts_dec_2026.png)
*Parts from the December 2026 version, each one built as a single solid by the simulator that runs Onshape's own standard library. The flange and the plate came from the live site at exactly the sizes in the prompt. The phone stand is the converted BenchCAD stand, with its back tilted about 16 degrees. The laptop stand was set to 250 mm wide. The rest are hand-checked examples.*

![The CAD AI panel open beside a Part Studio, with a Phone Stand feature built as one part and its dialog listing 16 sizes such as Base Width 3.15 in and Back Height 3.9 in](images/history/2026-12-30_onshape_panel_phone_stand.png)
*December 30: this is what it can do now. I clicked "a phone stand 80 mm wide" in the CAD AI panel inside Onshape, and it added a phone stand as one part, 3.15 in (80 mm) wide, with 16 sizes I can change in the dialog. No copying, no pasting, no API keys.*

![A Detailed Book feature in Onshape with Block Width 5.5 in, Block Height 8.5 in, Block Depth 1.3 in, Cover Thickness 0.1 in and Spine Radius 0.75 in, next to the CAD AI panel](images/history/2026-12-30_onshape_panel_book.png)
*Also December 30: a book from the panel, with the page block, both covers and its sizes in the dialog. It's basically the final product, but it's not perfect. The book has no back side (the spine isn't there), so there's still room to improve.*

![Eight parts built in a real Onshape Part Studio: a gear, a bolt circle flange, a spoked wheel, a mug, a knurled knob, a hex bolt, a bottle and a pen](images/onshape_parts.jpg)
*November 2026, in a real Onshape Part Studio: eight features, each one a clean solid.*

![A TV on a stand with an Ethernet port, built in Onshape](images/tv_example.jpg)
*The hand-checked TV example. I added it after the AI kept burying the screen inside the bezel.*

---

## 5. AI models over time

### Models in use now (December 30, 2026)

This comes from the live site's health check (`/health`) on December 30, 2026. Everything is on a free tier.

| Job | Model | Provider |
| --- | --- | --- |
| Writing FeatureScript, repairing it, writing build plans, and choosing from the datasets | Gemini 2.5 Flash first. If Gemini is busy, paused or out of quota, Groq takes over | Google (OpenAI-compatible API) |
| Writing and repairing FeatureScript (Groq side) | `openai/gpt-oss-120b`, then `openai/gpt-oss-20b`, then `qwen/qwen3.8-27b` | Groq |
| Reading sizes and the design brief from the prompt | `openai/gpt-oss-120b`, with a rule-based reader ([promptDimensions.js](../promptDimensions.js)) when no AI answers | Groq |
| Quick extraction steps | `openai/gpt-oss-20b` | Groq |
| General text, and the last fallback | `qwen/qwen3.8-27b` | Groq |
| Reading sketches and photos (Images tab) | `meta-llama/llama-4-scout-17b-16e-instruct` | Groq |
| Optional shape generator (DeepCAD model in the Generator menu) | Text2CAD, trained on DeepCAD | Runs on Modal |

The site uses 9 Groq keys (one per stage) and makes 3 candidates per request. No model gets the last word on what you get back, though. Every answer is test-built by the simulator (on Modal), checked for design problems, and compared with the datasets first (section 2). A lot of requests never touch a model at all. Exact standard parts, hand-checked examples and spur gears come straight from the datasets and the gear generator.

### How the models changed

| When | Model or provider | Used for | Why it changed |
| --- | --- | --- | --- |
| April 2026 (just a plan) | Gemini or OpenAI, called from C++ | Turning a prompt into geometry specs | I ended up picking Groq when I actually wrote the code |
| April 19 to May 2026 | Groq `llama-3.3-70b-versatile` | Writing and fixing FeatureScript | Too weak at FeatureScript without a ton of instruction, so I moved to bigger Groq models |
| May 2026 | Groq vision model (`llama-4-scout`) | Reading sketches and photos | Still the vision model today |
| May 15 to 16, 2026 | DeepSeek, OpenRouter, Ollama | Trying for better reasoning and bigger limits than Groq's free tier | DeepSeek and Ollama ran on my own computer, and the site has to run in the cloud, so I went back to Groq |
| May 2026 onward | Groq `openai/gpt-oss-120b` (main), `qwen` (fallback), a fast model for extraction, up to 9 keys | Every stage, with a model and a key per stage | Groq's free tier allows 8,000 tokens a minute, and big requests got rejected (413), which caused wrong-shape fallbacks |
| October 2026 onward | Text2CAD (trained on DeepCAD), optional | Predicting sketch and extrude steps, compiled to FeatureScript | Kept as an optional generator, since it can only make sketch and extrude parts |
| November 2, 2026 onward | Gemini through its OpenAI-compatible API, in front of Groq | Generation, repair and planning | Google retired several Gemini models during the project, so the server now switches to another Flash model on its own |
| December 17, 2026 | Groq `gpt-oss-20b` before `qwen` | Code-generation fallback | It was better than `qwen` at FeatureScript |

If there's one thing I learned from all this switching, it's that no free model writes reliable FeatureScript by itself. What finally made the results reliable was everything around the model: test builds, design checks, specific feedback, and real dataset parts to fall back on. A better model never fixed it on its own.

---

## 6. Past designs in detail

None of these describe the running code anymore. I'm keeping them here because each one taught me something the current version still depends on.

### 6.1 The C++ bridge and the Variable Studio mailbox (April 2026)

FeatureScript runs inside Onshape and can't call out to an AI, and an outside program can't call into FeatureScript. So the two sides talked through a shared spot in the document:

1. **The FeatureScript interface.** A feature with a text box ("What do you want to build?") and a "Send to AI Server" checkbox. It saved the prompt with `setVariable` (`AI_PROMPT`, `AI_STATUS = PENDING`, `AI_RESULT`).
2. **The C++ bridge.** A program on my computer that checked the document every few seconds (by microversion) for a new prompt.
3. **The brain.** When there was a new prompt, the bridge called the AI.
4. **Writing back.** The bridge wrote the answer (coordinates, sizes or FeatureScript) into a Variable Studio or Feature Studio in the same document and set the status to DONE.

**Why I dropped it:**
- It needed a program running all the time, plus API access to every user's document.
- Prompts stored in a file the AI rewrites kept getting lost.
- Publishing it for everyone would have meant handling everyone's API keys.

The idea of working inside your own document came back in December as the Onshape app. This time it uses OAuth and Onshape's own panel, so nothing has to sit there polling.

### 6.2 The learning loop and the neural reranker (May 2026)

I can't change a hosted model's weights, so the app "learned" by picking better context for the next request:

1. `/generate` called `learning.fetchLearningContext(prompt)`. That searched the Supabase tables `cad_memory`, `cad_knowledge`, `shape_knowledge` and good past `generations`, plus local seed knowledge and local FeatureScript docs (split into chunks and scored against the prompt).
2. **The reranker** (`adaptiveNetwork.js`, hidden layers 14 x 10 x 6) scored every candidate row. It looked at keyword overlap, shape match, memory quality, source type, success and failure rate, how often a row was used, how recent it was, whether it had FeatureScript pattern text, and related failure notes. Its weights were saved in the Supabase table `cad_learning_state`.
3. The best rows went into the prompt as `DATABASE CONTEXT`, with matching documentation snippets under "FeatureScript documentation snippets to obey".
4. Every result was saved in `generations` with a timestamp.
5. **Feedback** changed each linked memory row's `quality_score` through the `record_cad_feedback` function:

   | Event | Change |
   | --- | --- |
   | good, helpful | +0.08 |
   | copied | +0.04 |
   | debug requested | -0.03 |
   | compile error, needs fix | -0.08 |
   | bad | -0.12 |

   The same feedback trained the reranker. The server also asked the AI to look over the database and save a new lesson.
6. The schema came from `supabase/migrations/20260505213000_adaptive_cad_memory.sql`, seeded by `npm run seed:knowledge` from `data/cadKnowledge.json` and the knowledge and pruning CSVs, and checked with `npm run db:learning-report`.

`learning.js`, `adaptiveNetwork.js` and the Supabase tables are still around and still supply reference rows. They just stopped being the main thing driving quality once test builds and dataset parts took over. A memory row can tell you how to do something. Only a build tells you whether it worked.

### 6.3 Groq model routing (May 2026)

Instead of one model doing everything, settings picked a model for each stage:

| Setting | Stage | Default back then |
| --- | --- | --- |
| `GROQ_MODEL` | Main FeatureScript writer | `openai/gpt-oss-120b` |
| `GROQ_COMPLEX_MODEL` | Complex writing and debugging | Same as `GROQ_MODEL` |
| `GROQ_DIM_MODEL` | Reading sizes from the prompt | The complex model, so organic prompts ("a realistically shaped carrot") got the big model early |
| `GROQ_FAST_MODEL` | Simple extraction | A smaller, faster model |
| `GROQ_FALLBACK_MODEL` | When the others hit rate limits | `qwen` |
| `GROQ_MAX_COMPLETION_TOKENS` | Longest answer allowed | Raised so long features didn't get cut off |

Two fixes from back then stuck around. A cylinder with a bore goes through a tested sketch path instead of the AI, and organic shapes need spline profiles with several points and a real revolve axis.

### 6.4 Multi-key orchestration (May 2026)

The free tier limits each key, so one request could use up to nine Groq keys (`GROQ_API_KEY` through `GROQ_API_KEY9`, or a list in `GROQ_API_KEYS`). Each stage got its own key:

| Slot | Stage |
| --- | --- |
| k1 | Reading sizes and understanding the prompt |
| k2 | Gathering and summarizing reference context |
| k3 to k6 | Several detailed FeatureScript candidates at once |
| k7 | Judging the candidates and picking one |
| k8 | Repair |
| k9 | A simpler version, or final packaging |

With fewer keys, the stages just ran one after another. The results were labeled `multi_key_detailed`, `multi_key_repaired`, `multi_key_simplified`, `gear_template_fallback` and `recovery_failed`. Each response carried an `orchestration` object listing the stages, the keys used, where the references came from, warnings and anything left out. The site still sends that object, and the key slots still exist. But these days the free providers in front of Groq and the build checks matter a lot more than how many keys there are.

### 6.5 The Groq-first architecture (May 23, 2026)

After the May 23 restructure, the design looked like this:

- **Model first.** Groq was the main brain. Keywords and shape hints only helped find references. They didn't decide the route anymore.
- **Three passes.** Understand the prompt, gather references (FeatureScript docs, memory rows, dataset rows), then write several candidates, score them with the static checker, repair the best one, and if that failed, ask for a simpler editable version.
- **No hard blocks.** "Hard blocked" answers stopped being normal.
- **One template left.** The only template fallback was the spur gear.
- **The checker.** The static checker (`sanitizeFeatureScript`, `validateFeatureScript`, `hasFatalFeatureScriptPatterns`) caught the mistakes that kept coming up: missing `skSolve`, wrong extrude argument maps, wrong revolve axis types, bad `evPlane` use, made-up helpers, vectors built from lengths without dividing by `inch`, unsafe hole order, cut-off files and shaky whole-body fillets.
- **A failure collection.** Bad generations went into `data/failureCorpus.jsonl` as test cases.

**What it was missing:** any way to know whether code that passed the static checks actually built, or whether what it built was the right shape. A static checker can't see a flange that comes out as a plain disc. That's the gap the October test builds and the later design checks filled.

---

## 7. Problems that shaped the project

| Problem | What I did about it |
| --- | --- |
| Onshape's API rejected my hand-built requests (HMAC, paths, payload shapes) | Learned Onshape's real formats, and later went OAuth-only, with no API keys from users |
| A program had to run on my computer | Moved to JavaScript and a website in the cloud |
| The school network blocked tools | Hosted the site myself on Render |
| Prompts stored inside files the AI rewrites got lost | Gave the code back to the user instead of editing their file |
| Free models write FeatureScript that looks right and fails | Automatic cleanup rules, then offline test builds, then design checks |
| Groq's free tier: 8,000 tokens a minute, and 413 errors on big requests | Multiple keys, smaller prompts that fit the limit, free providers in front |
| Code that builds but is the wrong shape (a flange as a disc, a sealed mug) | Design checks on the built part, fed back to the AI |
| Free models kept getting retired or rate-limited | Automatic model switching, pausing providers that keep failing, dataset backups |
| Everyday objects came out as plain blocks | Design briefs, the plan compiler, hand-checked examples, and the AI choosing from real datasets |
| Sizes drifted when the AI converted mm to inches | Snapping dialog sizes to the sizes in the prompt |

---

## 8. Sources for this document

- **My development log** from the project (`docs/documentation/doc.md` and `docs/documentation/errorlog.md`, which stay on my computer and aren't in this repository). It covers April 9 to May 23, 2026, day by day.
- **The commit history** of this repository, May 2 to December 28, 2026 (`git log`).
- **My older design documents**, which are now folded into section 6. The learning-loop write-up was removed from the repository in December 2026 but is still in its git history. The multi-key orchestration and May 23 architecture notes are kept with my development log in `docs/documentation/old_design_docs/`.
- **Other people's FeatureScript** I studied along the way, like the [updated spur gear FeatureScript](https://forum.onshape.com/discussion/15700/updated-spur-gear-featurescript) on the Onshape forum and the Gear Lab feature. They showed me what a good gear dialog looks like.
- **Screenshots** I took from April to May 2026 (section 4), and renders made with the project's simulator in December 2026.
- **Tests on the live site and in a real Onshape document** in November and December 2026, summarized in the README's Results section.
