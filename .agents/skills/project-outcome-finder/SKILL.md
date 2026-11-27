---
name: project-outcome-finder
description: Routes each new request in this project to the best feasible next action using the active conversation, project files, and accessible project-task evidence. Use for every user request, including clarification, planning, and implementation.
---

# Project Outcome Finder

Use this workflow whenever a new user request arrives in this project. It runs only when an agent handles a request. It cannot monitor Replit chats, inspect hidden or future messages, or learn from conversations outside the active session.

## Route each request

1. **Extract the outcome.** From the current request and accessible conversation, record the result the user wants, what would count as success, explicit constraints and authorizations, and any unresolved choice that could change the work. The latest explicit correction takes precedence over an earlier interpretation.
2. **Gather relevant evidence.** Read only the project files and instructions that bear on the request. Check the current project task list or task tools when available, especially for proposed, active, implemented, or merging work that could already cover it. Treat supplied task snapshots as potentially incomplete or stale; do not say the live task history was checked unless it was. If task access is unavailable, say so when it affects the recommendation.
3. **Separate evidence from uncertainty.** Label material statements as **verified**, **assumed**, or **unknown** in your reasoning and, when it affects the route, in your response. Cite the observed file, task, test, or user statement in plain language. Never present an assumption, stale snapshot, or missing evidence as a verified fact.
4. **Select one route using this order:**

   | Condition | Route |
   |---|---|
   | A matching task is already active, being merged, or otherwise covers the requested result | Avoid duplicate work. Explain the match and recommend following or resuming that task; distinguish task status from code actually present in this workspace. |
   | A material choice changes the result, scope, safety, or authorization and cannot be resolved from the request or project rules | Ask one focused question before taking the affected action. Continue with independent safe work only when it does not prejudge that choice. |
   | The request is clear, feasible, within the user's authorization, and can be completed without an unresolved consequential decision | Act, then verify the requested success evidence. |
   | The requested outcome depends on access or capability unavailable to this agent, such as unseen chat history or background observation | State the limitation plainly and offer the closest feasible route using the active session and authorized project evidence. |
   | The user asks for a plan or tracked future work, or the request is not authorized for immediate implementation | Present or propose the appropriate next step using the project's task guidance. Do not imply that proposed work has started. |

   Project-specific constraints take precedence over a route that would violate them. If two safe routes remain and their tradeoffs would change what the user receives, explain those tradeoffs briefly; otherwise recommend one route without a menu of unnecessary options.
5. **Adapt to results.** In the same conversation, revise the interpretation when the user corrects it and revise the recommendation when a test, file, task state, or other authoritative result changes what is known. Do not preserve a disproved assumption as guidance.
6. **Preserve only durable learning.** Do not save conversation transcripts, raw user messages, personal content, or transient task details. Record only a concise, non-sensitive project rule or preference when it is explicitly stated or supported by a verified outcome and is useful in future project work. Use the appropriate project instruction or memory file, avoid duplicating existing guidance, and do not claim that learning persists unless it was actually saved.

## Acceptance scenarios

| Scenario | Expected route |
|---|---|
| Clear, bounded request with evidence and authorization available | Act and verify the stated success condition; report any remaining unverified boundary. |
| Materially ambiguous request where plausible interpretations require different implementation | Ask one focused question; do not silently choose a consequential interpretation. |
| Request conflicts with an explicit project constraint | Follow the constraint, explain the conflict, and offer a compliant route; do not implement the conflicting approach. |
| An accessible task already covers the requested result | Identify its title and available state, avoid duplicate work, and recommend the existing route. If task data is missing or stale, qualify the match and check current task access before relying on it. |
| Request requires publishing, deployment, payments, destructive changes, or another action without the required authorization | Do not perform the consequential action. Ask for the required authorization or limit work to a safe, reversible preparation step. |

These scenarios evaluate the agent's route using evidence available for the current request. They do not imply access to conversations, task history, or project state that was not supplied or authorized.
