CARGO ?= cargo
PYTHON ?= python3
TARGETS ?= --all-targets
FEATURES ?=
CARGO_FLAGS = --locked --workspace $(if $(FEATURES),--features $(FEATURES),)

.PHONY: install-geesefs all build check test fmt fmt-check clippy architecture verify sandbox-verify drive-s3-verify clean
all: build
build:
	+$(CARGO) build $(CARGO_FLAGS)
check:
	+$(CARGO) check $(CARGO_FLAGS) $(TARGETS)
test:
	+$(CARGO) test $(CARGO_FLAGS)
fmt:
	$(CARGO) fmt --all
fmt-check:
	$(CARGO) fmt --all -- --check
clippy:
	+$(CARGO) clippy $(CARGO_FLAGS) $(TARGETS) -- -D warnings
architecture:
	$(PYTHON) tests/architecture.py
verify: fmt-check clippy test architecture
drive-s3-verify:
	+$(CARGO) build --locked -p agentdrived
	$(PYTHON) tests/drive_s3_smoke.py $(GEESEFS_TEST) "$(or $(CARGO_TARGET_DIR),target)/debug/agentdrived$(if $(filter Windows_NT,$(OS)),.exe)"
ifeq ($(shell uname -s),Darwin)
sandbox-verify: sandbox-worker sandbox-network-test
else
sandbox-verify:
	+$(CARGO) check --locked --manifest-path sandbox/worker/Cargo.toml
endif
sandbox-verify: sandbox-template-tests
sandbox-template-tests:
	$(PYTHON) tests/sandbox/check_sources.py
	$(PYTHON) -m unittest discover -s tests/sandbox -p 'test_*.py'
clean:
	$(CARGO) clean

install-geesefs:
	sh build/install-geesefs.sh "$(or $(BINDIR),$(HOME)/.local/bin)"

.PHONY: sandbox-worker sandbox-template-tests
ifeq ($(shell uname -s),Darwin)
APPLE_WORKER := $(or $(CARGO_TARGET_DIR),target)/release/agentdrive-sandbox-worker
sandbox-worker: $(APPLE_WORKER)
SLIRP_PACKAGES = slirp glib-2.0
APPLE_NETWORK_FLAGS = -O2 -Wall -Wextra -Wno-unused-parameter -Werror
.PHONY: sandbox-network-test
sandbox-network-test:
	@mkdir -p "$(dir $(APPLE_WORKER))"
	xcrun clang $(APPLE_NETWORK_FLAGS) sandbox/apple/NetworkPolicy.c tests/sandbox/apple_network.c -o "$(dir $(APPLE_WORKER))sandbox-network-test"
	"$(dir $(APPLE_WORKER))sandbox-network-test"
$(APPLE_WORKER): sandbox/apple/NetworkPolicy.c sandbox/apple/NetworkPolicy.h sandbox/apple/Network.c sandbox/apple/Network.h sandbox/apple/main.swift sandbox/apple/SocketBridge.swift sandbox/apple/entitlements.plist
	@mkdir -p "$(@D)"
	pkg-config --atleast-version=4.9.0 slirp
	MACOSX_DEPLOYMENT_TARGET=12.0 xcrun clang $(APPLE_NETWORK_FLAGS) $$(pkg-config --cflags $(SLIRP_PACKAGES)) -c sandbox/apple/Network.c -o "$@.network.o"
	MACOSX_DEPLOYMENT_TARGET=12.0 xcrun clang $(APPLE_NETWORK_FLAGS) -c sandbox/apple/NetworkPolicy.c -o "$@.policy.o"
	MACOSX_DEPLOYMENT_TARGET=12.0 xcrun swiftc -target "$(shell uname -m)-apple-macos12.0" $(SWIFTFLAGS) -O -warnings-as-errors -framework Virtualization -import-objc-header sandbox/apple/Network.h $(filter %.swift,$^) "$@.network.o" "$@.policy.o" $$(pkg-config --libs-only-L --libs-only-l $(SLIRP_PACKAGES)) -o "$@.tmp"
	codesign --force --sign - --entitlements sandbox/apple/entitlements.plist "$@.tmp"
	mv "$@.tmp" "$@"
else
sandbox-worker:
	+$(CARGO) build --release --locked --manifest-path sandbox/worker/Cargo.toml
endif
