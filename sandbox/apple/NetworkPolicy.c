#include "NetworkPolicy.h"
#include <arpa/inet.h>
#include <net/ethernet.h>
#include <string.h>

// The VM has one Ethernet peer. Only ARP and packets from its assigned IPv4
// address to public destinations may enter the user-mode network.
bool sandbox_frame_allowed(const struct ifaddrs *interfaces, struct in_addr guest_ip, const uint8_t *frame, size_t size) {
    if (size < ETHER_HDR_LEN) return false;
    uint16_t type;
    memcpy(&type, frame + 12, sizeof(type));
    if (ntohs(type) == ETHERTYPE_ARP) return true;
    if (ntohs(type) != ETHERTYPE_IP || size < ETHER_HDR_LEN + 20 || !interfaces) return false;
    const uint8_t *ip = frame + ETHER_HDR_LEN;
    if (ip[0] != 0x45 || memcmp(ip + 12, &guest_ip, 4) != 0) return false;
    const uint8_t *dst = ip + 16;
    if (dst[0] == 0 || dst[0] == 10 || dst[0] == 127 || dst[0] >= 224 ||
        (dst[0] == 100 && (dst[1] & 0xc0) == 64) ||
        (dst[0] == 169 && dst[1] == 254) ||
        (dst[0] == 172 && (dst[1] & 0xf0) == 16) ||
        (dst[0] == 192 && dst[1] == 168)) return false;
    for (const struct ifaddrs *iface = interfaces; iface; iface = iface->ifa_next) {
        if (!iface->ifa_addr || iface->ifa_addr->sa_family != AF_INET) continue;
        const struct sockaddr_in *local = (const struct sockaddr_in *)iface->ifa_addr;
        if (!memcmp(dst, &local->sin_addr, 4)) return false;
        if (iface->ifa_broadaddr && iface->ifa_broadaddr->sa_family == AF_INET) {
            const struct sockaddr_in *broadcast = (const struct sockaddr_in *)iface->ifa_broadaddr;
            if (!memcmp(dst, &broadcast->sin_addr, 4)) return false;
        }
    }
    return true;
}
