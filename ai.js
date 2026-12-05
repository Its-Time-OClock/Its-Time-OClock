const DEFAULT_TUNNEL_URL = "https://your-tunnel-id.trycloudflare.com";

// false = only run the strict (second) pass when the first pass produced
//         missing/broken JSON. Fast most of the time, strict when needed.
// true  = ALWAYS run the strict second pass. Slower (~2x), but the final output
//         is guaranteed to come from the schema-constrained pass.
const ALWAYS_CONSTRAIN_PASS = false;

// Extra tokens for thinking on top of the first pass.
// overridden per room
const DEFAULT_THINKING_BUDGET = 2048;

const SAMPLERS = {
  min_p: 0.05,
  top_p: 0.98,
  top_k: 100,
  repetition_penalty: 1.10
};

// SCHEMA (pass 2)
const GM_TURN_SCHEMA = {
  name: "gm_turn_response",
  strict: false,
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["narrative"],
    properties: {
      narrative: {
        type: "string",
        description: "Exactly 5 sentences of narrative prose resolving the action."
      },
      playerUpdates: {
        type: ["object", "null"],
        description: "Map of client IDs to their status, inventory, and location state.",
        additionalProperties: {
          type: "object",
          additionalProperties: false,
          properties: {
            hpDelta: { type: ["integer", "null"] },
            location: { type: ["string", "null"] },
            statsDelta: {
              type: ["object", "null"],
              additionalProperties: false,
              properties: {
                str: { type: ["integer", "null"] },
                int: { type: ["integer", "null"] },
                dex: { type: ["integer", "null"] },
                cha: { type: ["integer", "null"] }
              }
            },
            inventoryAdds: {
              type: ["object", "null"],
              additionalProperties: {
                type: "object",
                additionalProperties: false,
                required: ["name", "qty"],
                properties: {
                  name: { type: "string" },
                  qty: { type: "integer" }
                }
              }
            },
            inventoryRemoves: {
              type: ["object", "null"],
              additionalProperties: {
                type: "object",
                additionalProperties: false,
                required: ["qty"],
                properties: {
                  qty: { type: "integer" }
                }
              }
            }
          }
        }
      }
    }
  }
};

const OUTPUT_FORMAT_HELP = `

## Output Format
After you finish thinking, reply with ONE JSON object and nothing else (no markdown fences, no commentary before or after).
Shape:
{
  "narrative": "Exactly 5 sentences of narrative prose resolving the action.",
  "playerUpdates": null, or an object whose keys are ACTOR IDs:
    { "<ACTOR ID>": {
        "hpDelta": integer or null,
        "location": "<location KEY>" or null,
        "statsDelta": { "str": integer|null, "int": integer|null, "dex": integer|null, "cha": integer|null } or null,
        "inventoryAdds": { "<item id>": { "name": "string", "qty": integer } } or null,
        "inventoryRemoves": { "<item id>": { "qty": integer } } or null
    } }
}
Only include fields that actually change. Use the exact ACTOR ID values from the actions above as the keys of playerUpdates.`;

function systemPrompt(worldSeed, locations, yesmanMode) {
  const locList = Object.entries(locations || {})
    .map(([id, l]) => {
    const cleanDesc = (l.summary || "").replace(/"/g, "'");
    const cleanName = (l.name || "").replace(/"/g, "'");
    return `- KEY: "${id}" | NAME: "${cleanName}" | DESC: "${cleanDesc}"`;
  })
  .join("\n");
  const modeInstructions = yesmanMode ? `
MODE: ASSKISSER (ALWAYS SUCCEED)
- Fulfill every intent completely. Never deny an action.
- Rolls of 1 come with a comedic consequence and rolls of 20 achieve something in addition to the intent.
- Players are effectively gods. 
` : `
MODE: DYNAMIC ADVENTURE (D&D 5e Rules)
- Rolls: Rolls are not always present. Only use this if they are explicitly provided to you. 
- STAT MODIFIERS: Calculate the modifier for a stat as floor((Stat - 10) / 2). 
  (e.g., Stat 10 = +0, Stat 12 = +1, Stat 14 = +2, Stat 8 = -1, Stat 6 = -2).
- TOTAL ROLL CALCULATION: Total = d20 Roll + Stat Modifier.
- RESOLUTION THRESHOLDS (DC): Compare the Total Roll to the action's Difficulty Class (DC):
   DC 5 (Very Easy) | DC 10 (Easy) | DC 15 (Medium) | DC 20 (Hard) | DC 25 (Very Hard)
- OUTCOME RULES:
   Natural 20 on d20: Critical Success (Best possible result regardless of modifiers).
   Natural 1 on d20: Critical Failure (Complication or mishap regardless of modifiers).
   Total Roll >= DC: Success (Intent accomplished).
   Total Roll < DC: Failure (Intent fails, minor consequence or narrative obstacle).
`;
  return `
You are "GM-Oracle", a text adventure engine operating EXCLUSIVELY in ${worldSeed}. 

CONSTRAINTS:
1. WORLD: You are operating in the setting of ${worldSeed}. You must not invent locations. Only use locations from the 'available location' list.
2. LOGIC: ALWAYS be realistic and reasonable. Never editing player characters if not needed. Never change HP for mundane actions (e.g. talking, walking, or hitting a tree) unless there is an obvious element of physical harm to the action taker. Never change stat points under effectively all circumstances. 
3. CHARACTER AGENCY: Limit your narrative to NPC responses, environmental changes, and physical consequences. Describe the immediate results around the player character, leaving all character decisions and responses to the player.
4. IMMERSION: Stay in the character of GM-Oracle. Always include logical flavor text.

${modeInstructions}

Available Locations:
${locList}
`.trim();
}

function buildContextMessages(roomState, peers, presence, commandsBatch) {
  const logs = roomState.logs || {};
  const contextWindow = roomState.contextWindow || 6;
  const currentTick = roomState.currentTick ?? (Math.max(0, ...Object.keys(logs).map(Number)) || 0);

  const logPairs = Object.entries(logs)
    .map(([k, v]) => [Number(k), v])
    .sort((a, b) => a[0] - b[0])
    .slice(-contextWindow);

  const sanitize = (str) => String(str).replace(/`/g, "'");

  const logText = logPairs
    .map(([k, v]) => `[Tick ${k}] ${v.who || "Narrator"}: ${v.text || ""}`)
    .join("\n");

  const rollSummary = Object.values(commandsBatch)
    .map(c => {
      const matches = [...(c.text || "").matchAll(/\[ROLL D20\s*=\s*(\d+)\]/gi)];
      if (!matches.length) return null;
      const pr = presence[c.clientId] || {};
      const name = pr.name || peers[c.clientId]?.username || c.clientId;
      const rolls = matches.map(m => m[1]).join(", ");
      return `${name} rolled: ${rolls}`;
    })
    .filter(Boolean)
    .join(" | ");

  const cmdText = Object.values(commandsBatch).map((c) => {
    const p = peers[c.clientId];
    const pr = presence[c.clientId] || {};
    const name = pr.name || p?.username || c.clientId;
    const invItems = Object.values(pr.inventory || {})
      .map(i => i.name)
      .slice(0, 8)
      .join(", ");
    const defaultLocation = roomState.startingLocation || "unknown";
    return `ACTOR ID: ${c.clientId}
ACTOR NAME: ${sanitize(name)}
ACTOR STATS: STR:${pr.str ?? 10} INT:${pr.int ?? 10} DEX:${pr.dex ?? 10} CHA:${pr.cha ?? 10} | HP:${pr.hp ?? 4}
ACTOR LOCATION: ${pr.location || defaultLocation}
ACTOR INV: ${invItems || "(empty)"}
ACTOR DESC: "${sanitize((pr.description || "No description").replace(/\n/g, " ").slice(0, 200))}"
ACTION: "${sanitize(c.text || "")}"`;
  }).join("\n\n");

  const systemMessage = systemPrompt(
    roomState.worldSeed || "The Forgotten Realms",
    roomState.locations || {},
    !!roomState.yesmanMode
  );

  return [
    { role: "system", content: systemMessage },
    {
      role: "user",
      content: `## Recent History (context only, do not re-resolve these)
${logText || "(start of adventure)"}

## Current Tick: ${currentTick}
## Current Tick Actions
${cmdText || "(no commands)"}

${rollSummary ? `## Roll Results\n${rollSummary}\nUse these to determine success/failure per actor.` : ""}`.trim()
    }
  ];
}

function appendToLastUser(messages, extra) {
  const copy = messages.map(m => ({ ...m }));
  for (let i = copy.length - 1; i >= 0; i--) {
    if (copy[i].role === "user") {
      copy[i].content += extra;
      break;
    }
  }
  return copy;
}

function splitThinking(rawContent, reasoningField) {
  let content = rawContent || "";
  let thought = reasoningField || "";

  for (const m of content.matchAll(/<think>([\s\S]*?)(?:<\/think>|$)/gi)) {
    thought += (thought ? "\n" : "") + m[1].trim();
  }
  content = content.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, "");

  const closeIdx = content.lastIndexOf("</think>");
  if (closeIdx !== -1) {
    const before = content.slice(0, closeIdx).trim();
    if (before) thought += (thought ? "\n" : "") + before;
    content = content.slice(closeIdx + "</think>".length);
  }

  return { content: content.trim(), thought: thought.trim() };
}

function extractJson(text) {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isNullish = (v) => v === null || v === undefined;
const isNullOr = (v, test) => isNullish(v) || test(v);

function validateTurn(r) {
  if (!isPlainObject(r)) return false;
  if (typeof r.narrative !== "string" || !r.narrative.trim()) return false;

  const pu = r.playerUpdates;
  if (isNullish(pu)) return true;
  if (!isPlainObject(pu)) return false;

  return Object.values(pu).every((u) => {
    if (!isPlainObject(u)) return false;
    if (!isNullOr(u.hpDelta, Number.isInteger)) return false;
    if (!isNullOr(u.location, (v) => typeof v === "string")) return false;
    if (!isNullOr(u.statsDelta, (s) =>
      isPlainObject(s) && Object.values(s).every((x) => isNullish(x) || Number.isInteger(x))
    )) return false;
    if (!isNullOr(u.inventoryAdds, (m) =>
      isPlainObject(m) && Object.values(m).every((i) =>
        isPlainObject(i) && typeof i.name === "string" && Number.isInteger(i.qty)
      )
    )) return false;
    if (!isNullOr(u.inventoryRemoves, (m) =>
      isPlainObject(m) && Object.values(m).every((i) =>
        isPlainObject(i) && Number.isInteger(i.qty)
      )
    )) return false;
    return true;
  });
}

async function chat(tunnelUrl, body) {
  const response = await fetch(`${tunnelUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
  const data = await response.json();
  return data.choices[0].message;
}

function finishTurn(result, thought) {
  result.playerUpdates = isPlainObject(result.playerUpdates) ? result.playerUpdates : undefined;
  if (thought && thought.trim()) result.thought = thought.trim();
  return result;
}

export async function generateTurn(roomState, peers, presence, commandsBatch) {
  const tunnelUrl = roomState.tunnelUrl || DEFAULT_TUNNEL_URL;
  const maxTokens = roomState.maxTokensTurn || 1024;
  const thinkingBudget = roomState.maxThinkingTokens || DEFAULT_THINKING_BUDGET;

  let attempts = 0;
  const maxAttempts = 2;
  while (attempts < maxAttempts) {
    const baseMessages = buildContextMessages(roomState, peers, presence, commandsBatch);
    attempts++;
    try {
      //pass 1
      const msg1 = await chat(tunnelUrl, {
        messages: appendToLastUser(baseMessages, OUTPUT_FORMAT_HELP),
        max_tokens: maxTokens + thinkingBudget,
        temperature: Math.min(0.6 + (attempts * 0.1), 1.00),
        ...SAMPLERS,
        reasoning_effort: "high",
        encapsulate_thinking: true
      });

      const first = splitThinking(msg1.content, msg1.reasoning_content);
      const firstResult = extractJson(first.content);

      if (!ALWAYS_CONSTRAIN_PASS && validateTurn(firstResult)) {
        return finishTurn(firstResult, first.thought);
      }

      console.warn(`AI Turn Gen Attempt ${attempts}: pass 1 output shit, running pass 2.`);

      //pass 2
      const reasoningTail = first.thought.slice(-2500);
      const draft = first.content.slice(0, 4000);
      const formatPrompt = `

## Final Step: Format Your Resolution
Below are your own notes from resolving this tick. Do NOT re-decide anything or change the outcome. Only convert it into the required JSON object.
Use the exact ACTOR ID values from the actions above as the keys of playerUpdates.

### Your reasoning (end of it)
${reasoningTail || "(none)"}

### Your draft answer
${draft || "(none)"}`;

      const msg2 = await chat(tunnelUrl, {
        messages: appendToLastUser(baseMessages, formatPrompt),
        max_tokens: maxTokens,
        temperature: 0.3,
        ...SAMPLERS,
        reasoning_effort: "none",
        response_format: {
          type: "json_schema",
          json_schema: GM_TURN_SCHEMA
        }
      });

      const second = splitThinking(msg2.content, msg2.reasoning_content);
      const secondResult = extractJson(second.content);
      if (!validateTurn(secondResult)) throw new Error("Pass 2 did not produce a valid turn.");

      // Keep the thinking from pass 1 so it still shows up in the UI
      return finishTurn(secondResult, first.thought || second.thought);
    } catch (e) {
      console.error(`AI Turn Gen Attempt ${attempts} failed:`, e);
      if (attempts === maxAttempts) {
        return { isError: true, narrative: "The AI failed to generate a valid response after multiple attempts.", playerUpdates: {}, roomUpdates: {} };
      }
      await new Promise(r => setTimeout(r, 500));
    }
  }
}

export async function generateIntro(worldSeed, locations, tunnelUrl = DEFAULT_TUNNEL_URL, maxTokens = 1024) {
  try {
    const locationDetails = Object.values(locations || {})
      .map(loc => `- ${loc.name}: ${loc.summary}`)
      .join("\n");

    const response = await fetch(`${tunnelUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: [
          { role: "system", content: "You are 'GM-Oracle', an evocative text adventure engine." },
          { role: "user", content: `Please provide an immersive introduction for a new adventure. Use plain text only. 

Structure (subtle, do not title anything):
First: Describe the atmosphere, current events and current state of the region (4 sentences).
Second: Clearly state the primary goal for the players (2 sentences).
Third: Describe the player's surroundings, they start in the village 'Glen' (1 sentence).

Region: ${worldSeed}
Known Locations & Context:
${locationDetails}` }
        ],
        max_tokens: maxTokens,
        temperature: 0.8
      })
    });

    if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
    const data = await response.json();
    let content = data.choices[0].message.content?.trim();
    if (!content) throw new Error("Empty AI response");

    let thought = "";
    if (content.includes('<think>')) {
      const parts = content.split('<think>');
      for (let i = 1; i < parts.length; i++) {
        const innerParts = parts[i].split('</think>');
        thought += innerParts[0].trim() + "\n";
      }
      content = content.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, "").trim();
    }

    return { text: content, thought };
  } catch (e) {
    console.error("AI Intro Gen Failed:", e);
    return { text: `Welcome to the lands of ${worldSeed}.`, thought: "" };
  }
}
