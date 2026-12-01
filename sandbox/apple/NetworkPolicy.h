#include <ifaddrs.h>
#include <netinet/in.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

bool sandbox_frame_allowed(const struct ifaddrs *interfaces, struct in_addr guest_ip,
                           const uint8_t *frame, size_t size);
