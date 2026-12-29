def text_stats(args, context):
    text = args["text"]
    return {
        "characters": len(text),
        "lines": len(text.splitlines()),
    }
