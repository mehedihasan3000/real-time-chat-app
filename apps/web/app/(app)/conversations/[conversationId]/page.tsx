"use client";

import { use } from "react";

import { ConversationThreadWorkspace } from "@/components/chat/conversation-thread-workspace";

export default function ConversationPage({
  params,
}: {
  params: Promise<{ conversationId: string }>;
}) {
  const { conversationId } = use(params);
  return <ConversationThreadWorkspace conversationId={conversationId} />;
}
