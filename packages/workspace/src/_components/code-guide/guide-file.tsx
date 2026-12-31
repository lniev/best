import { useMemo } from "react";
import CodeEditor from "../tools/editor";
import { readGuideDocument } from "./document-model";
import { GuideDocument } from "./document";

export default function GuideFile({ name, text, onQuote }: {
  name: string;
  text: string;
  onQuote?(text: string): void;
}) {
  const guide = useMemo(() => readGuideDocument(text), [text]);
  const buffer = useMemo(() => ({ source: { doc: text } }), [text]);
  if (!guide) return <CodeEditor path={name} buffer={buffer} />;
  return <GuideDocument key={text} guide={guide} onQuote={onQuote} source={{ name, buffer }} />;
}
