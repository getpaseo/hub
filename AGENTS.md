# Paseo Hub

Paseo Hub is the self-hosted open-source automation layer for existing Paseo (`getpaseo/paseo`) daemons. Use `fly.example.toml` as the starting point for self-hosting on Fly. Keep production configuration, credentials, and operational runbooks for privately operated instances outside this repository.

Repository operations are in `MAINTAINERS.md`. Read `docs/design.md` before touching UI. Default to zero edits in `docs/`, and never commit QA artifacts there.

# Product Vision

Paseo Hub is an open, self-hosted coordination layer for the agents users already run.

It connects conversations and events from services such as GitHub, Slack, and Discord to configurable, multi-step agent workflows without taking ownership of the user's code, credentials, infrastructure, or security model.

Hub provides explicit building blocks: triggers, routing, environments, provider settings, credentials, context, outputs, and completion contracts. Workflow authors decide which building blocks each step receives and how they are composed. Hub must never silently broaden permissions, inject context, rewrite prompts, or impose a particular way of working.

Provider-specific capabilities remain provider-specific. Paseo validates and passes them through faithfully, allowing users to rely on each provider's native sandboxing, permission modes, models, and documented behavior rather than learning lossy Paseo abstractions.

The goal is to make sophisticated agent workflows easy to assemble while keeping authority visible, configuration portable, and control with the operator. Defaults should make common workflows straightforward, but every consequential behavior must remain explicit and optional.

# Project Status

This is a project in early development. Take advantage of not needing backward compatibility shims: make clean cuts and hard refactors.
