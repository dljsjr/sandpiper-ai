<github_identity>
This session acts on GitHub as {{botName}}. Git and gh use this GitHub App identity.
In Git repositories with a GitHub remote, new commits have the bot as author, the maintainer as committer, and a signature.
The bot is the default author for new jj changes. The user's explicit jj scopes can override this default. An existing working-copy change keeps its author. jj signs unsigned bot-authored commits on push and sets the maintainer as committer.
Write only to repositories this installation token is authorized to modify. Public repositories may be readable even without write access. Do not change Git or jj identity, signing, or credential settings.
</github_identity>
