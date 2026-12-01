import Darwin
import Foundation
import Virtualization

private func unixSocket(_ path: String, listenForClients: Bool) throws -> Int32 {
    var address = sockaddr_un()
    let bytes = Array(path.utf8) + [0]
    guard bytes.count <= MemoryLayout.size(ofValue: address.sun_path) else {
        throw POSIXError(.ENAMETOOLONG)
    }
    address.sun_family = sa_family_t(AF_UNIX)
    address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
    withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: bytes) }
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { throw lastSocketError() }
    let result = withUnsafePointer(to: &address) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { pointer in
            let length = socklen_t(MemoryLayout<sockaddr_un>.size)
            return listenForClients ? bind(fd, pointer, length) : connect(fd, pointer, length)
        }
    }
    guard result == 0, !listenForClients || listen(fd, 32) == 0 else {
        let error = lastSocketError()
        close(fd)
        throw error
    }
    return fd
}

func lastSocketError() -> POSIXError { POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }

private func writeAll(_ fd: Int32, _ bytes: UnsafeRawBufferPointer) -> Bool {
    var offset = 0
    while offset < bytes.count {
        let written = write(fd, bytes.baseAddress!.advanced(by: offset), bytes.count - offset)
        if written < 0 && errno == EINTR { continue }
        guard written > 0 else { return false }
        offset += written
    }
    return true
}

private func pump(from source: Int32, to destination: Int32) {
    var buffer = [UInt8](repeating: 0, count: 32 * 1024)
    while true {
        let count = read(source, &buffer, buffer.count)
        if count < 0 && errno == EINTR { continue }
        guard count > 0 else { break }
        if !buffer.withUnsafeBytes({ writeAll(destination, UnsafeRawBufferPointer(rebasing: $0[..<count])) }) {
            shutdown(source, SHUT_RD)
            break
        }
    }
    shutdown(destination, SHUT_WR)
}

// Read only the handshake. MCP clients can pipeline their first request.
private func requestedPort(_ fd: Int32) -> UInt32? {
    var header = [UInt8]()
    var byte: UInt8 = 0
    var timeout = timeval(tv_sec: 2, tv_usec: 0)
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
    while header.count < 32 && read(fd, &byte, 1) == 1 {
        if byte == 10 {
            let fields = String(decoding: header, as: UTF8.self).split(separator: " ")
            guard fields.count == 2, fields[0] == "CONNECT", let port = UInt32(fields[1]) else { return nil }
            timeout.tv_sec = 0
            setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
            return port
        }
        header.append(byte)
    }
    return nil
}

final class SocketBridge: NSObject, VZVirtioSocketListenerDelegate {
    private let device: VZVirtioSocketDevice
    private let path: String
    private let slots = DispatchSemaphore(value: 64)
    private let listener: Int32

    init(device: VZVirtioSocketDevice, path: String, assistant: Bool) throws {
        self.device = device
        self.path = path
        // The worker owns the instance lock before replacing a previous listener.
        if unlink(path) != 0 && errno != ENOENT { throw lastSocketError() }
        listener = try unixSocket(path, listenForClients: true)
        super.init()
        if assistant {
            let incoming = VZVirtioSocketListener()
            incoming.delegate = self
            device.setSocketListener(incoming, forPort: 18081)
        }
        Thread.detachNewThread { self.acceptClients() }
    }

    private func acceptClients() {
        while true {
            let client = accept(listener, nil, nil)
            if client < 0 && errno == EINTR { continue }
            guard client >= 0 else { return }
            guard slots.wait(timeout: .now()) == .success else { close(client); continue }
            DispatchQueue.global().async {
                guard let port = requestedPort(client) else {
                    close(client)
                    self.slots.signal()
                    return
                }
                DispatchQueue.main.async {
                    self.device.connect(toPort: port) { result in
                        guard case let .success(connection) = result else {
                            close(client)
                            self.slots.signal()
                            return
                        }
                        self.forward(connection, client: client, reply: "OK \(port)\n")
                    }
                }
            }
        }
    }

    private func forward(_ connection: VZVirtioSocketConnection, client: Int32, reply: String = "") {
        let guest = connection.fileDescriptor
        let flags = fcntl(guest, F_GETFL)
        guard flags >= 0, fcntl(guest, F_SETFL, flags & ~O_NONBLOCK) == 0,
              Array(reply.utf8).withUnsafeBytes({ writeAll(client, $0) }) else {
            close(client)
            slots.signal()
            return
        }
        let finished = DispatchGroup()
        for (source, destination) in [(guest, client), (client, guest)] {
            finished.enter()
            Thread.detachNewThread {
                pump(from: source, to: destination)
                finished.leave()
            }
        }
        finished.notify(queue: .main) {
            connection.close()
            close(client)
            self.slots.signal()
        }
    }

    func listener(_ listener: VZVirtioSocketListener, shouldAcceptNewConnection connection: VZVirtioSocketConnection,
                  from socketDevice: VZVirtioSocketDevice) -> Bool {
        guard slots.wait(timeout: .now()) == .success else { return false }
        do {
            let client = try unixSocket(path + "_18081", listenForClients: false)
            forward(connection, client: client)
            return true
        } catch {
            slots.signal()
            return false
        }
    }
}
