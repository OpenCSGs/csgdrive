CARGO ?= cargo
PYTHON ?= $(if $(filter Windows_NT,$(OS)),python,python3)
HOST_OS := $(if $(filter Windows_NT,$(OS)),Windows,$(shell uname -s))
TARGETS ?= --all-targets
FEATURES ?=
CARGO_FLAGS = --locked --workspace $(if $(FEATURES),--features $(FEATURES),)

.PHONY: install-mount-client all build check test fmt fmt-check clippy architecture verify sandbox-verify drive-s3-verify clean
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
	$(PYTHON) tests/drive_s3_smoke.py $(NATIVE_MOUNT_TEST) "$(or $(CARGO_TARGET_DIR),target)/debug/agentdrived$(if $(filter Windows_NT,$(OS)),.exe)"
ifeq ($(HOST_OS),Darwin)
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

install-mount-client:
	$(PYTHON) build/install-rclone.py $(if $(BINDIR),"$(BINDIR)")

PACKAGE_PLATFORMS ?= $(if $(filter Windows_NT,$(OS)),windows,$(if $(filter Darwin,$(HOST_OS)),macos linux,linux))
PACKAGE_DIR ?= $(CURDIR)/target/dist
LINUX_BUILD_IMAGE ?= rust:1-bookworm

.PHONY: package package-macos package-linux package-linux-docker package-native package-binaries
# Run the Windows packaging step after the other desktop build has released desktop/dist.
package: $(addprefix package-,$(filter-out windows,$(PACKAGE_PLATFORMS)))
ifneq ($(filter windows,$(PACKAGE_PLATFORMS)),)
	+$(MAKE) package-windows
endif

.PHONY: package-macos-csgclaw
package-macos-csgclaw: export CSGCLAW_TEMPLATE_DIR ?= $(CURDIR)/target/ubuntu-csgclaw
package-macos-csgclaw: package-macos

ifeq ($(HOST_OS),Darwin)
package-macos: package-native
else
package-macos:
	@echo "Building the macOS worker requires Apple's SDK. Run 'make package' on a Mac to build both packages." >&2; exit 1
endif
ifeq ($(HOST_OS)-$(if $(filter Linux,$(HOST_OS)),$(shell uname -m)),Linux-x86_64)
package-linux: package-native
else ifneq ($(filter Darwin Linux,$(HOST_OS)),)
package-linux: package-linux-docker
else
package-linux:
	@echo "Build these packages on macOS or Linux." >&2; exit 1
endif

# MinGW-w64 cross-compiles the Windows app on macOS and Linux; Windows uses MSVC.
WINDOWS_TARGET := $(if $(filter Windows_NT,$(OS)),x86_64-pc-windows-msvc,x86_64-pc-windows-gnu)
.PHONY: package-windows
package-windows:
	+$(CARGO) build --release --locked --target $(WINDOWS_TARGET) -p agentdrive -p agentdrived
	$(PYTHON) build/package-windows.py "$(or $(CARGO_TARGET_DIR),target)/$(WINDOWS_TARGET)/release" "$(PACKAGE_DIR)"

package-linux-docker:
	@docker info >/dev/null 2>&1 || { echo "Start Docker with linux/amd64 support to build the Linux package. On a Mac, use PACKAGE_PLATFORMS=macos to build only the macOS package." >&2; exit 1; }
	docker buildx build --platform linux/amd64 --build-arg "RUST_IMAGE=$(LINUX_BUILD_IMAGE)" \
		--output "type=local,dest=$(abspath $(PACKAGE_DIR))" -f build/package-linux.Dockerfile .
package-binaries:
	+$(CARGO) build --release --locked -p agentdrive -p agentdrived
package-native: package-binaries sandbox-worker
	$(PYTHON) build/package.py "$(or $(CARGO_TARGET_DIR),target)/release" \
		"$(or $(CARGO_TARGET_DIR),$(if $(filter Darwin,$(HOST_OS)),target,sandbox/worker/target))/release/agentdrive-sandbox-worker" "$(PACKAGE_DIR)" --desktop

.PHONY: sandbox-worker sandbox-template-tests
ifeq ($(HOST_OS),Darwin)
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
