# BCUK-Game-Server-Manager

A standalone, multi-game server management platform with its own web interface and API, integrated into [BCUK-Bot-4](https://github.com/Battle-Cattle/BCUK-Bot-4). Hytale comes first, in the first release; Minecraft is one of the early games to follow.

**Not deployed: nothing here is in production.** No release has been installed anywhere, no database or audit spool exists outside development and tests, and no deployed version has to keep working. Breaking changes are fine: there is no backwards compatibility, migration-rollback, upgrade-path or legacy-data concern until the first release is deployed (the owner will say so, and this notice will change then). Review findings that only matter for an already-deployed system are out of scope.

**Status: Phase 1.** Phase 0 (assessment and architecture decisions) is complete; the workspace scaffold is in place and the supervisor is next. Conventions: [docs/conventions.md](docs/conventions.md).

- [Specification](docs/spec.md): the requirements.
- [Roadmap and issue map](docs/roadmap.md): the phases, how the GitHub issues map onto them, and the order of work.
