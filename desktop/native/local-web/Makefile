# Build the Web verifier and the independent service entry object only.
# The issuer links web-guard.o with its approved web_service_main(void).
CC = clang
CFLAGS = -arch arm64 -std=c11 -D_DARWIN_C_SOURCE -mmacosx-version-min=14.0 -fno-modules -fstack-protector-strong -Wall -Wextra -Werror -Wconversion -O2
OUT = build
CHECKS = ../local-reader/bridge.c
CHECKS_SHA = b9b334df1a575dab03e9030cf6a5137aeb6428c83275a7ef02d94d95da51dc6d

.PHONY: all check
all: $(OUT)/BestWebService.node $(OUT)/web-guard.o

$(OUT):
	mkdir -m 700 "$(OUT)"

# Share the exact Security.framework and ACL checks, never a loaded reader
# module, signer, executable, file picker or launch configuration. Make a
# separate compile unit with fixed Web identities. Fail on any source drift.
$(OUT)/web-verifier.c: $(CHECKS) Makefile | $(OUT)
	printf '%s  %s\n' '$(CHECKS_SHA)' '$(CHECKS)' | shasum -a 256 -cs
	sed -e 's/BestReader/BestWebService/g' \
	    -e 's/com\.best\.desktop\.reader/com.best.desktop.web-service/g' \
	    -e 's/return exports;/return napi_object_freeze(env, exports) == napi_ok ? exports : NULL;/' \
	    "$(CHECKS)" > "$@.new"
	grep -q 'com.best.desktop.web-service-verifier' "$@.new"
	! grep -Eq 'BestReader|com\.best\.desktop\.reader' "$@.new"
	printf '%s  %s\n' 'b53859d72550cf65d6c02a1f1d9e7a276ce22b947398eca3a7aff1c92f3e9766' '$@.new' | shasum -a 256 -cs
	mv "$@.new" "$@"

$(OUT)/BestWebService.node: $(OUT)/web-verifier.c
	test -f "$(NODE_INCLUDE)/node_api.h"
	$(CC) $(CFLAGS) -DNAPI_VERSION=8 -I"$(NODE_INCLUDE)" -bundle -undefined dynamic_lookup \
	  -framework Security -framework CoreFoundation "$<" -o "$@"

$(OUT)/web-guard.o: guard.c | $(OUT)
	$(CC) $(CFLAGS) -c "$<" -o "$@"

check: all
	clang-format --dry-run -Werror --style='{BasedOnStyle: LLVM, IndentWidth: 4, ColumnLimit: 100}' guard.c
	$(CC) $(CFLAGS) -DNAPI_VERSION=8 -I"$(NODE_INCLUDE)" --analyze -Xanalyzer -analyzer-output=text guard.c $(OUT)/web-verifier.c
