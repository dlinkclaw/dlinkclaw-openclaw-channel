---
name: dlink-task-delivery
description: Use before creating or editing a cron job / automation that delivers into a DLinkClaw conversation. Covers the delivery target format, the client-vs-third-party switch, and the failure modes that already caused repeated bugs.
emoji: "📮"
user-invocable: false
metadata: {"openclaw": {"requires": {"config": ["channels.dlink.enabled"]}}}
---

# DLinkClaw 定时任务投递

In this channel the delivery target is a **conversation**, not a bot address.
Getting it wrong fails silently: the job runs, no error is raised, and nobody
receives anything.

## Target format

```
Direct (single chat):  user:<empId>-<agentId>[#sk=<sessionKey>][#ch=<ewx,qq,dd,feishu>]
Group chat:            group:<chatId>-<memberId>[#sk=<sessionKey>][#ch=<ewx,qq,dd,feishu>]
```

- `<agentId>` here is the **Agent's id**, not the `agentId` field inside it.
- Keyed segments may appear in any order and may be omitted.
- Never omit the first segment. A target with no `-` is not a valid conversation.

## The client-vs-third-party rule

There are exactly two behaviors, and they are chosen by presence, not by value:

| Intent | Send | Result |
|---|---|---|
| Client only | `channels` absent or empty string | Delivers to DLinkClaw client, mirrors nowhere |
| Client + third party | `#ch=ewx` (or qq/dd/feishu) | Delivers to client **and** mirrors to those channels |

`msgType: "task"` means the third-party whitelist is authoritative: an empty
list really does mean zero third-party delivery. `msgType: "chat"` (normal chat
replies) keeps the legacy behavior of fanning out to all authorized members.

Practical consequence: if a user unchecks every third-party box, you must send
`msgType: "task"` with an **empty** channels value. Sending the field as absent
lets the relay fall back to legacy fan-out, and the message is mirrored anyway.

## Mistakes that already happened here

1. **Unchecked third-party boxes still delivered.** Cause: `channels` sent as
   `undefined`, so the relay could not distinguish "none selected" from "not
   specified".
2. **Duplicate delivery.** Cause: the same logical message published twice, once
   as text and once with media. Send text and media as **one** job.
3. **Session list showed one extra entry.** Cause: a sessionKey carrying a
   trailing `#` segment was parsed as a second key. Trim empty segments.
4. **Channel selection not written back.** Cause: the UI wrote the selection only
   to local state. The value must reach the relay request, not just the form.

## Checklist before saving

1. Target starts with `user:` or `group:` and has at least one `-`.
2. If the user wants client-only delivery, `channels` is present and empty.
3. `sessionKey`, if included, has no empty `#` segments.
4. One job produces one message. Do not split text and attachments into two jobs.
