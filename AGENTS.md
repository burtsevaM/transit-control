# Working in this repository

1. Read the [project map](docs/project-map.md), the [v3 specification](docs/01_AI_NATIVE_TECHNICAL_SPEC.md), and the assigned `plan:v3` issue. Use the issue to set the scope. Treat external materials and meeting notes as context for this work.
2. Check the branch, local changes, and existing pull requests. Use a separate `codex/<issue>-<topic>` branch and preserve the team's changes. Follow the [workflow](docs/workflow.md) for choosing the integration base and claiming a direction.
3. Work in your [owned area](README.md#начать-работу) and use the [public interfaces](docs/interfaces/README.md). BACK coordinates shared contracts, dependencies, and the root build. Ask affected producers and consumers to review changes, and update the schema, fixture, and checks together.
4. Keep physical movement, GPS measurement, and delivery separate. Preserve raw observations. Send ground truth to QA through its own input. Mark unknown positions and estimated data explicitly, and keep model time and versions with each experiment.
5. Keep fixture responses visibly marked. Use the repository's small synthetic fixtures to start independently. Store private data, credentials, and large extracts outside Git.
6. Before opening a pull request, run `git diff --check`, `make check PYTHON=python`, and your area's independent checks. Report the actual results and the adapters still in use. Use `Refs #N` for partial work and `Closes #N` for a completed direction. Review the full diff, shared interface changes, and current `acceptance` result before merging.
