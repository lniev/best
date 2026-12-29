import * as reactQuery from "@tanstack/react-query";
import type { ApiClient } from "@best/api-client";
import type {
  AiModel,
  AiModelList,
  AvailableModelList,
  Conversation,
  ConversationList,
  CreateAiModelDto,
  CreateConversationDto,
  CreateSkillDto,
  MessageList,
  ModelAccess,
  ModelProviderList,
  ModelUserPage,
  Skill,
  SkillList,
  SkillToolList,
  TranslationModel,
  UpdateSkillDto,
  UpdateAiModelDto,
  UpdateConversationDto,
} from "@best/contracts";
import {
  createGeneratedApi,
  type GetHelloQueryResult,
  type ListAvailableModelsQueryResult,
} from "@best/api-client/generated";

function useGreetingTypes(client: ApiClient, query: reactQuery.QueryClient) {
  const api = createGeneratedApi(client);
  const { useGetHello } = api.bindHooks(reactQuery);
  const text: Promise<string> = api.getHello({ auth: false });
  const result: GetHelloQueryResult | undefined = useGetHello().data;
  const cached: string | undefined = query.getQueryData(api.getGetHelloQueryKey());
  const fetched: Promise<string> = query.fetchQuery(api.getGetHelloQueryOptions());
  const selected: number = useGetHello({
    query: { initialData: "hi", select: greeting => greeting.length },
    request: { signal: new AbortController().signal },
  }, query).data;
  // @ts-expect-error No implicit process-wide request client.
  createGeneratedApi();
  // @ts-expect-error Only request() can opt into a full success envelope.
  useGetHello({ request: { returnResponse: true } });
  // @ts-expect-error Query data is the greeting itself.
  void useGetHello().data?.data;
  // @ts-expect-error A typed key cannot be populated with the wrong data.
  query.setQueryData(api.getGetHelloQueryKey(), 123);
  // @ts-expect-error Login belongs to auth-client.
  api.login({});
  return { text, result, cached, fetched, selected };
}

void useGreetingTypes;

function useConversationTypes(
  client: ApiClient,
  id: string,
  input: UpdateConversationDto,
  createInput: CreateConversationDto,
) {
  const api = createGeneratedApi(client);
  const { useUpdateConversation, useDeleteConversation } = api.bindHooks(reactQuery);
  const created: Promise<Conversation> = api.createConversation(
    { ...createInput, modelId: id },
    { replay: false },
  );
  const createdDefault: Promise<Conversation> = api.createConversation({
    clientConversationId: id,
  });
  const page: Promise<ConversationList> = api.listConversations({ search: "title" });
  const detail: Promise<Conversation> = api.getConversation(id, { signal: new AbortController().signal });
  const updated: Promise<Conversation> = api.updateConversation(id, input, { replay: false });
  const deleted: Promise<null> = api.deleteConversation(id, { replay: false });
  const rename: Promise<Conversation> = useUpdateConversation().mutateAsync({ id, data: input });
  const remove: Promise<null> = useDeleteConversation().mutateAsync({ id });
  // @ts-expect-error Session creation still requires the client identifier.
  api.createConversation({});
  // @ts-expect-error modelId is a UUID string, not a key or number.
  api.createConversation({ clientConversationId: id, modelId: 1 });
  // @ts-expect-error Search applies only to the conversation list.
  api.listMessages(id, { search: "title" });
  // @ts-expect-error Streaming sends must use the raw transport.
  api.sendMessage(id, {});
  return { created, createdDefault, page, detail, updated, deleted, rename, remove };
}

void useConversationTypes;

function useModelTypes(
  client: ApiClient,
  id: string,
  createInput: CreateAiModelDto,
  updateInput: UpdateAiModelDto,
) {
  const api = createGeneratedApi(client);
  const {
    useListAvailableModels,
    useGetModelAccess,
    useListModelUsers,
    useListModelProviders,
    useListAiModels,
    useCreateAiModel,
    useUpdateAiModel,
    useSetAiModelEnabled,
    useSetDefaultAiModel,
    useTestAiModel,
  } = api.bindHooks(reactQuery);
  const available: Promise<AvailableModelList> = api.listAvailableModels({
    baseUrl: "https://web.test",
    signal: new AbortController().signal,
  });
  const availableResult: ListAvailableModelsQueryResult | undefined =
    useListAvailableModels().data;
  const availableHook: AvailableModelList | undefined = availableResult;
  const availableKey: readonly unknown[] = api.getListAvailableModelsQueryKey();
  const translation: Promise<TranslationModel> = api.getTranslationModel();
  const access: Promise<ModelAccess> = api.getModelAccess({ signal: new AbortController().signal });
  const users: Promise<ModelUserPage> = api.listModelUsers({
    search: "alice",
    page: 1,
    pageSize: 20,
  });
  const providers: Promise<ModelProviderList> = api.listModelProviders();
  const models: Promise<AiModelList> = api.listAiModels();
  const created: Promise<AiModel> = api.createAiModel(createInput, { replay: false });
  const updated: Promise<AiModel> = api.updateAiModel(id, updateInput, { replay: false });
  const enabled: Promise<AiModel> = api.setAiModelEnabled(id, { enabled: true }, { replay: false });
  const defaulted: Promise<AiModel> = api.setDefaultAiModel(id, { replay: false });
  const selected: Promise<AiModel> = api.setTranslationAiModel(id, { replay: false });
  const tested: Promise<AiModel> = api.testAiModel(id, { replay: false });
  const accessHook: ModelAccess | undefined = useGetModelAccess().data;
  const usersHook: ModelUserPage | undefined = useListModelUsers({ page: 2 }).data;
  const providersHook: ModelProviderList | undefined = useListModelProviders().data;
  const modelsHook: AiModelList | undefined = useListAiModels().data;
  const modelCount: number | undefined = useListAiModels({
    query: { select: list => list.list.length },
  }).data;
  const createdHook: Promise<AiModel> = useCreateAiModel({
    mutation: { retry: false },
    request: { replay: false },
  }).mutateAsync({ data: createInput });
  const updatedHook: Promise<AiModel> = useUpdateAiModel({
    request: { replay: false },
  }).mutateAsync({ id, data: updateInput });
  const enabledHook: Promise<AiModel> = useSetAiModelEnabled({
    request: { replay: false },
  }).mutateAsync({ id, data: { enabled: false } });
  const defaultedHook: Promise<AiModel> = useSetDefaultAiModel({
    request: { replay: false },
  }).mutateAsync({ id });
  const testedHook: Promise<AiModel> = useTestAiModel({
    request: { replay: false },
  }).mutateAsync({ id });
  // @ts-expect-error A path id must be a string UUID.
  api.setDefaultAiModel(123);
  // @ts-expect-error Options cannot force the auth adapter to replay a write.
  api.setDefaultAiModel(id, { replay: true });
  // @ts-expect-error A change of translation model must not be replayed.
  api.setTranslationAiModel(id, { replay: true });
  // @ts-expect-error Enabling requires a boolean body; no options-only form exists.
  api.setAiModelEnabled(id, { replay: false });
  // @ts-expect-error Generated query params are numeric page/pageSize.
  api.listModelUsers({ page: "1" });
  // @ts-expect-error Generated requests cannot opt into a full success envelope.
  api.listAvailableModels({ returnResponse: true });
  // @ts-expect-error Mutation request options also forbid replay.
  useSetDefaultAiModel({ request: { replay: true } });
  // @ts-expect-error Create DTO requires userIds.
  api.createAiModel({ name: "m", providerId: "p", modelKey: "k", maxOutputTokens: null, scope: "all" });
  // @ts-expect-error Update DTO does not accept the locked providerId.
  api.updateAiModel(id, { ...updateInput, providerId: "deepseek" });
  return {
    available, availableResult, availableHook, availableKey, access, users, providers, models, created, updated,
    enabled, defaulted, translation, selected, tested, accessHook, usersHook, providersHook, modelsHook,
    modelCount, createdHook, updatedHook, enabledHook, defaultedHook, testedHook,
  };
}

void useModelTypes;

function useSkillTypes(client: ApiClient, id: string, input: CreateSkillDto, patch: UpdateSkillDto) {
  const api = createGeneratedApi(client);
  const list: Promise<SkillList> = api.listSkills({ enabled: false, limit: 20 });
  const detail: Promise<Skill> = api.getSkill(id);
  const created: Promise<Skill> = api.createSkill(input, { replay: false });
  const updated: Promise<Skill> = api.updateSkill(id, patch, { replay: false });
  const deleted: Promise<null> = api.deleteSkill(id, { expectedVersion: 1 }, { replay: false });
  const messages = api.listMessages(id);
  const history: Promise<MessageList> = messages;
  const version = messages.then(page => page.list[0]?.skill?.version);
  // @ts-expect-error Lists must not carry the instruction body.
  void list.then(page => page.list[0].instructions);
  // @ts-expect-error Delete requires an explicit version in the query.
  api.deleteSkill(id);
  // @ts-expect-error PATCH requires an explicit version in the body.
  api.updateSkill(id, { enabled: false });
  // @ts-expect-error An authenticated request never takes caller identity.
  api.createSkill({ ...input, userId: 1 });
  return { list, detail, created, updated, deleted, history, version };
}

void useSkillTypes;

function useSkillPackageTypes(client: ApiClient, id: string, input: CreateSkillDto) {
  const api = createGeneratedApi(client);
  const { useListSkillTools } = api.bindHooks(reactQuery);
  const catalog: Promise<SkillToolList> = api.listSkillTools({ signal: new AbortController().signal });
  const tools: SkillToolList | undefined = useListSkillTools().data;
  const fields = {
    requires: ["fixture.read@1"], optional: [], sourceVersion: "1.0",
    references: [{ path: "references/a.md", content: "example" }],
  };
  const created = api.createSkill({ ...input, ...fields }, { replay: false });
  const updated = api.updateSkill(id, { expectedVersion: 1, ...fields }, { replay: false });
  const detail = api.getSkill(id);
  for (const result of [created, updated, detail]) {
    void result.then(skill => [skill.requires, skill.optional, skill.references?.[0]?.content, skill.sourceVersion]);
  }
  // @ts-expect-error The catalog never accepts a caller identity.
  api.listSkillTools({ userId: 1 });
  // @ts-expect-error Summaries must not carry private reference files.
  void api.listSkills().then(page => page.list[0].references);
  // @ts-expect-error A reference requires content as well as the path.
  api.updateSkill(id, { expectedVersion: 1, references: [{ path: "references/a.md" }] });
  return { catalog, tools };
}

void useSkillPackageTypes;
