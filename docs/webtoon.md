# 은지의 썰 만화

`webtoon` runs `review-cli.ts webtoon-tick` every 30 minutes from 20:00
through 23:30 KST on Mondays, Wednesdays and Fridays. It shares the
review-generation lock and retries only while no candidate, publication,
or publication attempt covers the date. A rejected candidate still
stops generation. The webtoon and text-story schedulers require an active publisher plan bound to the
same account. A withdrawn plan suppresses a preview before delivery is reserved. The review channel receives the ordered
four-panel album and a reject-only button. There is no manual approval path.

Each installment tells one self-contained fictional anecdote in four panels.
The same writer used by `story-preview` invents an incident in the first person.
It receives the current topic scope and recent episode topics. When Eunji's
archive is available, it can use features of her storytelling such as the
rhythm of a conversation. The script writer adapts the incident into scenes
and dialogue and saves the payoff for the last panel. The public caption
opens with the series title **은지의 썰 만화**. Every third caption ends with
a short reader question and the others close on Eunji's own line.

For optional inspiration it reads weekly Reddit top listings (`talesfromthejob`,
`MaliciousCompliance`, `work`, `antiwork`) once per KST day and caches
short excerpts privately in `/data/webtoon-reddit.json`. Sampled posts are
creative prompts only: the model writes a new situation in Eunji's Korean
office or commute context without translation, names, usernames or attribution.
Only the sampled Reddit IDs go in private draft provenance. Blocked,
unreachable or empty listings leave the regular topic rotation in place.

The script lists the outfits and belongings Eunji uses during the episode. Each panel
selects a numbered outfit, reusing it until she changes clothes. Home and weekend
outfits omit her work badge and work bag. The artist gets the same supporting cast,
recurring props and setting palette for all four panels. The framing moves from
the setting to Eunji's choice, then the action and the final reaction. In shared
scenes Eunji is on the left and her counterpart is on the right, in the same
order as their speech balloons. Four image requests run in parallel. Each sends
the panel's outfit and the same private PNG for Eunji's face and hair.
The default `DEFAULT_WEBTOON_IMAGE_MODEL` (`NANO_BANANA_IMAGE_MODEL`) uses Gemini `generateContent` with the
reference bytes and requests a square 2K illustration. A response that returns
the reference unchanged fails the panel. An explicit `gpt-image-*` setting
uses CPA's image edits endpoint. Missing or invalid reference PNGs stop
generation before the script or image requests. The local
Bun WebView compositor adds dialogue and narration over the upper 35%,
measures text fit, and captures 1080 × 1080 PNGs.

The existing credentialed watcher checks the sent preview and rejection
state under the account lock. From 21:00 KST on the candidate's own KST day
inside the 17:00–01:00 posting window, it can reserve one Graph carousel
under `SNS_WEBTOON_AUTO_PUBLISH` and the immutable `webtoon-auto-<KST day>`
marker. No owner approval is synthesized. An attempted webtoon consumes its
independent daily slot and an unresolved attempt is never replayed. AI
comment hiding is unchanged and does not target webtoons.

## Runtime files

Both pods read `/state/runtime.env` from distinct mounts; ambient values
can only disable grants. Roll out compatible readers for all shared `/data`
consumers before enabling generation. Once a webtoon draft exists, do not
roll any such worker back to a version that cannot read four-panel drafts
and their Graph reservations.

| Node file | Key | Value or default |
| --- | --- | --- |
| `/var/lib/sns-k3s/runtime/review-generation/runtime.env` | `SNS_WEBTOON` | `true` enables generation |
| same | `SNS_WEBTOON_REFERENCE` | `/data/review-reference/webtoon-eunji.png`; full PNG on the generator mount |
| same | `SNS_WEBTOON_IMAGE_MODEL` | Defaults to `DEFAULT_WEBTOON_IMAGE_MODEL` (`NANO_BANANA_IMAGE_MODEL`). A `gpt-image-*` value selects GPT edits. |
| same | `SNS_POST_LLM_MODEL` | `DEFAULT_POST_LLM_MODEL` |
| same | `CLIPROXY_API_KEY`, `SNS_LLM_BASE_URL` | Existing CPA key and optional base URL |
| same | `SNS_CARD_FONT_PATH` | Existing card-news Korean font (defaults to NanumBarunGothic) |
| both runtime files | `SNS_CARD_REVIEW_THREAD_ID` | Existing card-news topic for preview and result |
| `/var/lib/sns-k3s/runtime/runtime.env` | `SNS_WEBTOON_AUTO_PUBLISH` | `true` authorizes the credentialed publisher |

The default pod path `/data/review-reference/webtoon-eunji.png` maps to
`/var/lib/sns-k3s/data/review-reference/webtoon-eunji.png` on the node.
Neither grant nor the reference asset is set by the manifests.
