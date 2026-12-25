# Access: login or your own variables

By default every AI tool uses its own login (your Claude, ChatGPT or Google subscription).
An **access** (Settings → AI providers → Access) runs agents of one tool on something else:
a list of environment variables for that tool's process, on one computer. Templates fill in
the usual ones (Amazon Bedrock, Anthropic API key, OpenRouter); "custom" starts empty.

- Variables marked secret go straight into that computer's Keychain (service
  `bustlebox-access`, account `<access id>:<VARIABLE>`, written through `security -i` on
  stdin; never argv, a file or the hub database) and are never sent back.
- Variables that decide which programs run (`PATH`, `HOME`, `DYLD_*`, `NODE_OPTIONS`, …) are
  blocked. The tool's own billing variables that the access does not set are removed, so
  nothing inherited decides who pays.
- Only agents of that tool on that computer can use the access. Follow-up summaries of such
  an agent use the same access (or are skipped if it is on another computer).
- *Test access* sends one short request through it.

Code: `server/src/runtime/access-profiles.ts`.
