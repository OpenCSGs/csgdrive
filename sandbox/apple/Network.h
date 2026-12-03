// Creates one private IPv4 network. The caller owns the connected datagram socket.
int sandbox_network_open(const char *guest_ip, const char *gateway);
