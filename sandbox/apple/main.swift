import Darwin
import Foundation
import Virtualization

// Shared worker configuration written by agentdrived.
private struct VMConfig: Decodable {
    struct CPU: Decodable { let boot_vcpus: Int }
    struct Memory: Decodable { let size: UInt64 }
    struct Boot: Decodable { let kernel, cmdline: String }
    struct Disk: Decodable { let path: String }
    struct Serial: Decodable { let file: String }
    struct Share: Decodable {
        struct Directory: Decodable { let shared_dir: String; let read_only: Bool }
        let tag: String
        let backendfs_config: Directory
    }
    struct Socket: Decodable { let socket: String }
    struct Network: Decodable {
        enum Mode: String, Decodable { case nat }
        let mode: Mode
        let guest_ip, gateway: String
    }
    let cpus: CPU
    let memory: Memory
    let payload: Boot
    let disks: [Disk]
    let serial: Serial
    let fs: [Share]
    let vsock: Socket
    let net: [Network]?

    func machine() throws -> VZVirtualMachine {
        let config = VZVirtualMachineConfiguration()
        config.cpuCount = cpus.boot_vcpus
        config.memorySize = memory.size
        let loader = VZLinuxBootLoader(kernelURL: URL(fileURLWithPath: payload.kernel))
        loader.commandLine = payload.cmdline
        config.bootLoader = loader
        config.storageDevices = try disks.map { disk in
            let image = try VZDiskImageStorageDeviceAttachment(url: URL(fileURLWithPath: disk.path), readOnly: false)
            return VZVirtioBlockDeviceConfiguration(attachment: image)
        }
        config.directorySharingDevices = try fs.map { share in
            try VZVirtioFileSystemDeviceConfiguration.validateTag(share.tag)
            let device = VZVirtioFileSystemDeviceConfiguration(tag: share.tag)
            let directory = share.backendfs_config
            device.share = VZSingleDirectoryShare(directory: VZSharedDirectory(url: URL(fileURLWithPath: directory.shared_dir), readOnly: directory.read_only))
            return device
        }
        let console = VZVirtioConsoleDeviceSerialPortConfiguration()
        console.attachment = try VZFileSerialPortAttachment(url: URL(fileURLWithPath: serial.file), append: false)
        config.serialPorts = [console]
        config.socketDevices = [VZVirtioSocketDeviceConfiguration()]
        config.entropyDevices = [VZVirtioEntropyDeviceConfiguration()]
        config.networkDevices = try (net ?? []).map { settings in
            let network = VZVirtioNetworkDeviceConfiguration()
            let fd = sandbox_network_open(settings.guest_ip, settings.gateway)
            guard fd >= 0 else { throw lastSocketError() }
            network.attachment = VZFileHandleNetworkDeviceAttachment(fileHandle: FileHandle(fileDescriptor: fd, closeOnDealloc: true))
            return network
        }
        try config.validate()
        return VZVirtualMachine(configuration: config)
    }
}

private func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(EXIT_FAILURE)
}

private final class Worker: NSObject, VZVirtualMachineDelegate {
    let config: VMConfig
    let vm: VZVirtualMachine
    var bridge: SocketBridge?
    init(_ config: VMConfig) throws {
        self.config = config
        vm = try config.machine()
    }
    func start() {
        vm.delegate = self
        vm.start { result in
            do {
                try result.get()
                guard let sockets = self.vm.socketDevices.first as? VZVirtioSocketDevice else { fail("Missing virtio socket device") }
                self.bridge = try SocketBridge(device: sockets, path: self.config.vsock.socket,
                                               assistant: self.config.fs.contains { $0.tag == "assistant-state" })
                print("{\"state\":\"booting\"}")
                fflush(stdout)
                Thread.detachNewThread {
                    while let line = readLine() {
                        if line == "stop" { break }
                        if line == "ping" { print("{\"state\":\"alive\"}"); fflush(stdout) }
                        else { fail("Unknown worker command") }
                    }
                    DispatchQueue.main.async { self.vm.stop { error in
                        if let error = error { fail(error.localizedDescription) }
                        exit(EXIT_SUCCESS)
                    } }
                }
            } catch { fail(error.localizedDescription) }
        }
    }
    func guestDidStop(_ virtualMachine: VZVirtualMachine) { exit(EXIT_SUCCESS) }
    func virtualMachine(_ virtualMachine: VZVirtualMachine, didStopWithError error: Error) { fail(error.localizedDescription) }
}

// Reaching this probe verifies dyld loaded the packaged worker and its dependencies.
if CommandLine.arguments.dropFirst().elementsEqual(["--check"]) { exit(EXIT_SUCCESS) }
guard CommandLine.arguments.count == 2 else { fail("Expected VM configuration path") }
signal(SIGPIPE, SIG_IGN)
umask(0o077)
do {
    let path = URL(fileURLWithPath: CommandLine.arguments[1])
    let lock = open(path.deletingLastPathComponent().appendingPathComponent("worker.lock").path, O_CREAT | O_WRONLY, 0o600)
    guard lock >= 0, flock(lock, LOCK_EX | LOCK_NB) == 0 else { throw lastSocketError() }
    let config = try JSONDecoder().decode(VMConfig.self, from: Data(contentsOf: path))
    let worker = try Worker(config)
    worker.start()
    withExtendedLifetime(worker) { dispatchMain() }
} catch { fail(error.localizedDescription) }
