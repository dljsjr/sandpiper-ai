# Compaction and branch summaries

Sandpiper loads the summary extension from [pi-session](https://git.dougstephen.dev/sandpiper/pi-session). It uses Pi's summarizer and prompts for compaction and `/tree` branch summaries, then adds two blocks.

## What the summary adds

After Pi's `<read-files>` and `<modified-files>` lists, a summary can end with:

```xml
<skills-loaded>
These skills were loaded before this summary. Their instructions are no longer in context. Load a skill again before you do work that it covers.
<skill>trail</skill>
<skill path="/path/to/local/SKILL.md">local</skill>
</skills-loaded>

<earlier-conversation>
The full conversation before this summary is still in the session file. To recall its details, use the rutter skill and add --include-active to rutter commands.
</earlier-conversation>
```

- **`<skills-loaded>`** names each skill whose instructions left the model's context. A skill from the catalog appears by name; the catalog stays in the system prompt. A skill loaded from a path outside the catalog also carries its `path`. The block lists skills loaded with the `skill` tool or a `/skill:name` command. A skill that a `codemode` script loads counts too, whether or not the script's output included its instructions; like Pi's file lists, the block counts a script's calls without knowing what reached the model. It leaves out a skill that is loaded again in the messages that stay in context, and is omitted when no skill qualifies.
- **`<earlier-conversation>`** appears only when the `rutter` skill is in the catalog.

## Across later summaries

Each summary saves its skill list in the entry's `details` as `skillsLoaded`, next to Pi's `readFiles` and `modifiedFiles`. Later compactions and branch summaries merge those lists, so a skill loaded before several compactions stays listed until it is loaded again.

Pi carries file lists forward only from summaries it wrote itself. Sandpiper carries them forward for its own summaries, so `<read-files>` and `<modified-files>` keep accumulating as they do with Pi's defaults.

## When Sandpiper does not write the summary

If writing the summary fails, Pi reports the error and writes its own summary instead. That summary has no added blocks, and its file lists restart from the files in the summarized messages.
