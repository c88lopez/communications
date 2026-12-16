# src/CLAUDE.md

## No `unknown` where the shape is known

Don't type data as `unknown` when you know, or can define, its shape. In particular, request data (`@Body()`, `@Param()`, `@Query()`) gets a DTO: the output type of a zod schema, produced by a pipe that validates it. A handler never sees unvalidated input.

- The schema is the DTO's single source. Export its output type (`z.output<typeof schema>`) instead of writing a class or interface that repeats it. There's no class-validator here.
- The pipe is `ZodPipe` (`common/zod.pipe.ts`), which throws `BadRequestException` with zod's issues: `@Body(new ZodPipe(sendInput)) input: SendInput`, with the schema and its output type in the module's `*.dto.ts`.
- Responses are typed too (`MessageBody`, `TemplateBody`, `SenderBody`), not passed through as `unknown` or `any`. Client metadata is `Prisma.JsonValue` (`JsonValue` in `messages/message-body.ts`).

`unknown` is right only where a value really is untyped until checked:

- the input of a validator or pipe (`ZodPipe.transform(input: unknown)`, `validateEnv`)
- caught errors (`.catch((err: unknown) => ...)`)
- a framework value that's narrowed right after (`req.route` in `metrics/metrics.service.ts`)

Lint enforces this in controllers: `typescript/no-restricted-types` bans `unknown` in `src/**/*.controller.ts` (`.oxlintrc.json`). Elsewhere it's this rule, not a lint rule, so don't add `unknown` there to avoid writing a type.
