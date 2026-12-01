#include "Network.h"
#include "NetworkPolicy.h"
#include <arpa/inet.h>
#include <errno.h>
#include <glib.h>
#include <ifaddrs.h>
#include <libslirp.h>
#include <net/ethernet.h>
#include <net/route.h>
#include <poll.h>
#include <pthread.h>
#include <stdbool.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

struct network {
    int guest, routes;
    Slirp *slirp;
    struct in_addr guest_ip;
    GArray *pollfds;
    struct ifaddrs *interfaces;
};

static void refresh_interfaces(struct network *net) {
    if (net->interfaces) freeifaddrs(net->interfaces);
    net->interfaces = NULL;
    struct ifaddrs *addresses;
    if (getifaddrs(&addresses) == 0) net->interfaces = addresses;
}

static ssize_t send_frame(const void *data, size_t size, void *opaque) {
    struct network *net = opaque;
    ssize_t written = send(net->guest, data, size, MSG_DONTWAIT);
    // Slirp permits dropping a frame when the virtual NIC cannot receive it.
    if (written < 0 && (errno == EAGAIN || errno == ENOBUFS)) return (ssize_t)size;
    return written;
}
static int64_t clock_ns(void *opaque) { return g_get_monotonic_time() * 1000; }
static void register_socket(int fd, void *opaque) { /* Polled on the next iteration. */ }
static void notify(void *opaque) { /* All Slirp calls run on the poll thread. */ }

static int add_poll(int fd, int events, void *opaque) {
    struct network *net = opaque;
    struct pollfd item = {.fd = fd};
    if (events & SLIRP_POLL_IN) item.events |= POLLIN;
    if (events & SLIRP_POLL_OUT) item.events |= POLLOUT;
    if (events & SLIRP_POLL_PRI) item.events |= POLLPRI;
    g_array_append_val(net->pollfds, item);
    return (int)net->pollfds->len - 1;
}
static int revents(int index, void *opaque) {
    struct network *net = opaque;
    int events = g_array_index(net->pollfds, struct pollfd, index).revents;
    return (events & POLLIN ? SLIRP_POLL_IN : 0) | (events & POLLOUT ? SLIRP_POLL_OUT : 0) |
           (events & POLLPRI ? SLIRP_POLL_PRI : 0) | (events & POLLERR ? SLIRP_POLL_ERR : 0) |
           (events & POLLHUP ? SLIRP_POLL_HUP : 0);
}

static void *run_network(void *opaque) {
    struct network *net = opaque;
    uint8_t buffer[65536];
    for (;;) {
        g_array_set_size(net->pollfds, 0);
        add_poll(net->guest, SLIRP_POLL_IN, net);
        add_poll(net->routes, SLIRP_POLL_IN, net);
        uint32_t timeout = UINT32_MAX;
        slirp_pollfds_fill_socket(net->slirp, &timeout, add_poll, net);
        struct pollfd *fds = (void *)net->pollfds->data;
        int result = poll(fds, net->pollfds->len, timeout == UINT32_MAX ? -1 : (int)timeout);
        if (result < 0 && errno == EINTR) continue;
        if (result < 0 || (fds[0].revents | fds[1].revents) & (POLLERR | POLLHUP | POLLNVAL)) break;
        if (fds[1].revents & POLLIN) {
            // Coalesce route changes and include newly assigned host addresses before forwarding.
            while (recv(net->routes, buffer, sizeof(buffer), MSG_DONTWAIT) > 0) {}
            refresh_interfaces(net);
        }
        slirp_pollfds_poll(net->slirp, 0, revents, net);
        if (fds[0].revents & POLLIN) {
            ssize_t n = recv(net->guest, buffer, sizeof(buffer), 0);
            if (n > 0 && sandbox_frame_allowed(net->interfaces, net->guest_ip, buffer, n)) slirp_input(net->slirp, buffer, (int)n);
        }
    }
    slirp_cleanup(net->slirp);
    g_array_free(net->pollfds, TRUE);
    if (net->interfaces) freeifaddrs(net->interfaces);
    close(net->routes);
    close(net->guest);
    g_free(net);
    return NULL;
}

int sandbox_network_open(const char *guest_ip, const char *gateway) {
    int pair[2];
    if (socketpair(AF_UNIX, SOCK_DGRAM, 0, pair) < 0) return -1;
    struct network *net = g_new0(struct network, 1);
    net->guest = pair[0];
    net->routes = socket(PF_ROUTE, SOCK_RAW, 0);
    if (net->routes < 0) goto error;
    refresh_interfaces(net);
    if (!net->interfaces) goto error;
    struct in_addr router;
    if (inet_pton(AF_INET, guest_ip, &net->guest_ip) != 1 || inet_pton(AF_INET, gateway, &router) != 1) {
        errno = EINVAL;
        goto error;
    }
    const struct in_addr mask = {.s_addr = htonl(0xfffffffc)};
    SlirpConfig config = {
        .version = 6, .in_enabled = true, .disable_host_loopback = true,
        .disable_dhcp = true, .disable_dns = true, .if_mtu = 1500, .if_mru = 1500,
        .vnetwork = {.s_addr = router.s_addr & mask.s_addr}, .vnetmask = mask,
        .vhost = router, .vdhcp_start = net->guest_ip
    };
    // libslirp's explicit timers are for IPv6 router advertisements. IPv4 uses poll timeouts.
    static const SlirpCb callbacks = {
        .send_packet = send_frame, .clock_get_ns = clock_ns, .notify = notify,
        .register_poll_socket = register_socket, .unregister_poll_socket = register_socket
    };
    net->slirp = slirp_new(&config, &callbacks, net);
    if (!net->slirp) { errno = EINVAL; goto error; }
    net->pollfds = g_array_new(FALSE, FALSE, sizeof(struct pollfd));
    pthread_t thread;
    int status = pthread_create(&thread, NULL, run_network, net);
    if (status != 0) { errno = status; goto error; }
    pthread_detach(thread);
    return pair[1];
error: {
    int saved = errno;
    if (net->slirp) slirp_cleanup(net->slirp);
    if (net->pollfds) g_array_free(net->pollfds, TRUE);
    if (net->interfaces) freeifaddrs(net->interfaces);
    if (net->routes >= 0) close(net->routes);
    close(pair[0]);
    close(pair[1]);
    g_free(net);
    errno = saved;
    return -1;
}
}
