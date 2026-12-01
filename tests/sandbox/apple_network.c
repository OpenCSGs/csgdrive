#include "../../sandbox/apple/NetworkPolicy.h"
#include <arpa/inet.h>
#include <assert.h>
#include <string.h>

int main(void) {
    struct sockaddr_in local = {.sin_family = AF_INET};
    struct ifaddrs iface = {.ifa_addr = (struct sockaddr *)&local};
    struct in_addr guest;
    inet_pton(AF_INET, "198.51.100.10", &local.sin_addr);
    inet_pton(AF_INET, "10.0.2.2", &guest);
    uint8_t frame[34] = {0};
    frame[12] = 8;
    frame[14] = 0x45;
    memcpy(frame + 26, &guest, 4);
    const char *blocked[] = {"0.0.0.1", "10.0.2.1", "127.0.0.1", "169.254.169.254",
                             "172.16.0.1", "192.168.1.1", "224.0.0.1", "198.51.100.10"};
    for (size_t i = 0; i < sizeof(blocked) / sizeof(*blocked); i++) {
        inet_pton(AF_INET, blocked[i], frame + 30);
        assert(!sandbox_frame_allowed(&iface, guest, frame, sizeof(frame)));
    }
    inet_pton(AF_INET, "1.1.1.1", frame + 30);
    assert(sandbox_frame_allowed(&iface, guest, frame, sizeof(frame)));
    assert(!sandbox_frame_allowed(NULL, guest, frame, sizeof(frame)));
    assert(!sandbox_frame_allowed(&iface, guest, frame, 33));
    frame[26] = 42;
    assert(!sandbox_frame_allowed(&iface, guest, frame, sizeof(frame)));
    frame[12] = 0x86;
    frame[13] = 0xdd;
    assert(!sandbox_frame_allowed(&iface, guest, frame, sizeof(frame)));
}
