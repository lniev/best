.PHONY: all
CC = clang
OUT = build
FLAGS = -arch arm64 -mmacosx-version-min=14.0 -fno-modules -fstack-protector-strong -Wall -Wextra -Werror -O2 -DNAPI_VERSION=8 -I"$(NODE_INCLUDE)"
CFLAGS = $(FLAGS) -std=c11 -D_DARWIN_C_SOURCE -Wconversion
OBJCFLAGS = $(FLAGS) -fobjc-arc
FILES = Session.m Documents.m Picker.m
HEADERS = Session.h Documents.h Picker.h

# For release signing before constructing ReaderDistribution.bridgeSha256.
# Do not copy the unsigned output into the desktop package.
all: $(OUT)/BestReader.node

$(OUT):
	mkdir -m 700 "$(OUT)"

$(OUT)/reader.o: ../local-reader/bridge.c | $(OUT)
	test -f "$(NODE_INCLUDE)/node_api.h"
	$(CC) $(CFLAGS) -Dnapi_register_module_v1=register_reader \
	  -Dnode_api_module_get_api_version_v1=reader_api_version -c "$<" -o "$@"

$(OUT)/files.o: Module.m $(HEADERS) | $(OUT)
	$(CC) $(OBJCFLAGS) -Dnapi_register_module_v1=register_files \
	  -Dnode_api_module_get_api_version_v1=files_api_version -c "$<" -o "$@"

$(OUT)/bridge.o: Bridge.c | $(OUT)
	$(CC) $(CFLAGS) -c "$<" -o "$@"

$(OUT)/BestReader.node: $(OUT)/reader.o $(OUT)/files.o $(OUT)/bridge.o $(FILES) $(HEADERS)
	$(CC) $(OBJCFLAGS) -bundle -undefined dynamic_lookup -framework Security \
	  -framework CoreFoundation -framework Foundation -framework AppKit \
	  -framework UniformTypeIdentifiers $(filter %.o %.m,$^) -o "$@"
