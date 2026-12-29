"use client";

import * as reactQuery from "@tanstack/react-query";
import { generatedApi } from "./client";

export const {
  useGetHello,
  useCreateConversation,
  useListConversations,
  useGetConversation,
  useUpdateConversation,
  useDeleteConversation,
  useListMessages,
  useListAvailableModels,
} = generatedApi.bindHooks(reactQuery);
