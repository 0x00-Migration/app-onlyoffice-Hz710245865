#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

static int (*real_bind)(int, const struct sockaddr *, socklen_t);
static int (*real_connect)(int, const struct sockaddr *, socklen_t);
static int (*real_setsockopt)(int, int, int, const void *, socklen_t);
static int (*real_getsockopt)(int, int, int, void *, socklen_t *);
static int (*real_getsockname)(int, struct sockaddr *, socklen_t *);
static int (*real_getpeername)(int, struct sockaddr *, socklen_t *);
static int (*real_close)(int);
static int (*real_accept)(int, struct sockaddr *, socklen_t *);
static int (*real_accept4)(int, struct sockaddr *, socklen_t *, int);

#define FDMAX 8192
static int local_ports[FDMAX];
static int peer_ports[FDMAX];
static char mapped[FDMAX];
static pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;

static void init_reals(void) {
  if (!real_bind) real_bind = dlsym(RTLD_NEXT, "bind");
  if (!real_connect) real_connect = dlsym(RTLD_NEXT, "connect");
  if (!real_setsockopt) real_setsockopt = dlsym(RTLD_NEXT, "setsockopt");
  if (!real_getsockopt) real_getsockopt = dlsym(RTLD_NEXT, "getsockopt");
  if (!real_getsockname) real_getsockname = dlsym(RTLD_NEXT, "getsockname");
  if (!real_getpeername) real_getpeername = dlsym(RTLD_NEXT, "getpeername");
  if (!real_close) real_close = dlsym(RTLD_NEXT, "close");
  if (!real_accept) real_accept = dlsym(RTLD_NEXT, "accept");
  if (!real_accept4) real_accept4 = dlsym(RTLD_NEXT, "accept4");
}

static void preload_log(const char *msg) {
  const char *root = getenv("ONLYOFFICE_WORK_ROOT");
  if (!root || !root[0]) return;
  char path[1024];
  snprintf(path, sizeof(path), "%s/ds-logs/ds-preload.log", root);
  FILE *f = fopen(path, "a");
  if (!f) return;
  fprintf(f, "%s\n", msg);
  fclose(f);
}

static int env_port(const char *name, int fallback) {
  const char *v = getenv(name);
  if (!v || !v[0]) return fallback;
  int n = atoi(v);
  return n > 0 ? n : fallback;
}

static int sock_port(const struct sockaddr *addr, socklen_t len) {
  if (!addr) return -1;
  if (addr->sa_family == AF_INET && len >= (socklen_t)sizeof(struct sockaddr_in)) {
    return ntohs(((const struct sockaddr_in *)addr)->sin_port);
  }
  if (addr->sa_family == AF_INET6 && len >= (socklen_t)sizeof(struct sockaddr_in6)) {
    return ntohs(((const struct sockaddr_in6 *)addr)->sin6_port);
  }
  return -1;
}

static void remember(int fd, int local, int peer) {
  if (fd < 0 || fd >= FDMAX) return;
  pthread_mutex_lock(&mu);
  mapped[fd] = 1;
  local_ports[fd] = local;
  peer_ports[fd] = peer;
  pthread_mutex_unlock(&mu);
}

static void forget(int fd) {
  if (fd < 0 || fd >= FDMAX) return;
  pthread_mutex_lock(&mu);
  mapped[fd] = 0;
  local_ports[fd] = 0;
  peer_ports[fd] = 0;
  pthread_mutex_unlock(&mu);
}

static int lookup(int fd, int *local, int *peer) {
  if (fd < 0 || fd >= FDMAX) return 0;
  pthread_mutex_lock(&mu);
  int ok = mapped[fd];
  if (ok) {
    if (local) *local = local_ports[fd];
    if (peer) *peer = peer_ports[fd];
  }
  pthread_mutex_unlock(&mu);
  return ok;
}

static int is_unix_fd(int fd) {
  struct sockaddr_storage ss;
  socklen_t l = sizeof(ss);
  if (!real_getsockname) init_reals();
  if (real_getsockname(fd, (struct sockaddr *)&ss, &l) == 0 && ss.ss_family == AF_UNIX) return 1;
  return 0;
}

static int fill_inet(struct sockaddr *addr, socklen_t *len, int port) {
  struct sockaddr_in in;
  memset(&in, 0, sizeof(in));
  in.sin_family = AF_INET;
  in.sin_port = htons((uint16_t)(port > 0 ? port : 0));
  in.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  if (!addr || !len) {
    errno = EINVAL;
    return -1;
  }
  socklen_t need = (socklen_t)sizeof(in);
  if (*len < need) {
    memcpy(addr, &in, *len);
    *len = need;
    errno = EINVAL;
    return -1;
  }
  memcpy(addr, &in, need);
  *len = need;
  return 0;
}

static int rewrite_unix(int sockfd, const char *path, int do_bind, int local, int peer) {
  int type = SOCK_STREAM;
  socklen_t tlen = sizeof(type);
  getsockopt(sockfd, SOL_SOCKET, SO_TYPE, &type, &tlen);
  int fl = fcntl(sockfd, F_GETFL);
  int fdflags = fcntl(sockfd, F_GETFD);
  int u = socket(AF_UNIX, type, 0);
  if (u < 0) return -1;
  if (fl >= 0) fcntl(u, F_SETFL, fl);
  if (fdflags >= 0) fcntl(u, F_SETFD, fdflags);

  struct sockaddr_un un;
  memset(&un, 0, sizeof(un));
  un.sun_family = AF_UNIX;
  snprintf(un.sun_path, sizeof(un.sun_path), "%s", path);

  int r;
  if (do_bind) {
    unlink(path);
    r = real_bind(u, (struct sockaddr *)&un, sizeof(un));
  } else {
    r = real_connect(u, (struct sockaddr *)&un, sizeof(un));
  }
  if (r != 0) {
    int saved = errno;
    if (!do_bind && (saved == EINPROGRESS || saved == EAGAIN || saved == EALREADY)) {
      if (dup2(u, sockfd) < 0) {
        saved = errno;
        close(u);
        errno = saved;
        return -1;
      }
      close(u);
      remember(sockfd, local, peer);
      errno = saved;
      return -1;
    }
    close(u);
    errno = saved;
    return -1;
  }
  if (dup2(u, sockfd) < 0) {
    int saved = errno;
    close(u);
    errno = saved;
    return -1;
  }
  close(u);
  remember(sockfd, local, peer);
  return 0;
}

int bind(int sockfd, const struct sockaddr *addr, socklen_t addrlen) {
  init_reals();
  int port = sock_port(addr, addrlen);
  const char *ls = getenv("ONLYOFFICE_LISTEN_SOCK");
  int listen_port = env_port("ONLYOFFICE_LISTEN_PORT", 18000);
  if (ls && ls[0] && port == listen_port) {
    char buf[768];
    snprintf(buf, sizeof(buf), "bind %d -> unix %s", port, ls);
    preload_log(buf);
    return rewrite_unix(sockfd, ls, 1, listen_port, 0);
  }
  return real_bind(sockfd, addr, addrlen);
}

int connect(int sockfd, const struct sockaddr *addr, socklen_t addrlen) {
  init_reals();
  int port = sock_port(addr, addrlen);
  const char *ls = getenv("ONLYOFFICE_LISTEN_SOCK");
  const char *cs = getenv("ONLYOFFICE_CALLBACK_SOCK");
  int listen_port = env_port("ONLYOFFICE_LISTEN_PORT", 18000);
  int cb_port = env_port("ONLYOFFICE_CALLBACK_PORT", 18081);
  if (ls && ls[0] && port == listen_port) {
    return rewrite_unix(sockfd, ls, 0, 0, listen_port);
  }
  if (cs && cs[0] && port == cb_port) {
    char buf[768];
    snprintf(buf, sizeof(buf), "connect %d -> unix %s", port, cs);
    preload_log(buf);
    return rewrite_unix(sockfd, cs, 0, 0, cb_port);
  }
  return real_connect(sockfd, addr, addrlen);
}

int setsockopt(int sockfd, int level, int optname, const void *optval, socklen_t optlen) {
  init_reals();
  if (level != SOL_SOCKET && (lookup(sockfd, NULL, NULL) || is_unix_fd(sockfd))) {
    return 0;
  }
  return real_setsockopt(sockfd, level, optname, optval, optlen);
}

int getsockopt(int sockfd, int level, int optname, void *optval, socklen_t *optlen) {
  init_reals();
  if (level != SOL_SOCKET && (lookup(sockfd, NULL, NULL) || is_unix_fd(sockfd))) {
    if (optval && optlen && *optlen >= (socklen_t)sizeof(int)) {
      memset(optval, 0, sizeof(int));
      *optlen = (socklen_t)sizeof(int);
    }
    return 0;
  }
  return real_getsockopt(sockfd, level, optname, optval, optlen);
}

int getsockname(int sockfd, struct sockaddr *addr, socklen_t *addrlen) {
  init_reals();
  int local = 0, peer = 0;
  if (lookup(sockfd, &local, &peer)) {
    return fill_inet(addr, addrlen, local);
  }
  return real_getsockname(sockfd, addr, addrlen);
}

int getpeername(int sockfd, struct sockaddr *addr, socklen_t *addrlen) {
  init_reals();
  int local = 0, peer = 0;
  if (lookup(sockfd, &local, &peer)) {
    return fill_inet(addr, addrlen, peer);
  }
  return real_getpeername(sockfd, addr, addrlen);
}

int close(int fd) {
  init_reals();
  forget(fd);
  return real_close(fd);
}

int accept(int sockfd, struct sockaddr *addr, socklen_t *addrlen) {
  init_reals();
  int fd = real_accept(sockfd, addr, addrlen);
  if (fd >= 0) {
    int local = 0, peer = 0;
    if (lookup(sockfd, &local, &peer) || is_unix_fd(sockfd)) {
      int listen_port = env_port("ONLYOFFICE_LISTEN_PORT", 18000);
      remember(fd, local ? local : listen_port, 0);
      if (addr && addrlen) fill_inet(addr, addrlen, 0);
    }
  }
  return fd;
}

int accept4(int sockfd, struct sockaddr *addr, socklen_t *addrlen, int flags) {
  init_reals();
  if (!real_accept4) {
    int fd = accept(sockfd, addr, addrlen);
    if (fd >= 0 && (flags & SOCK_CLOEXEC)) fcntl(fd, F_SETFD, FD_CLOEXEC);
    if (fd >= 0 && (flags & SOCK_NONBLOCK)) {
      int fl = fcntl(fd, F_GETFL);
      if (fl >= 0) fcntl(fd, F_SETFL, fl | O_NONBLOCK);
    }
    return fd;
  }
  int fd = real_accept4(sockfd, addr, addrlen, flags);
  if (fd >= 0) {
    int local = 0, peer = 0;
    if (lookup(sockfd, &local, &peer) || is_unix_fd(sockfd)) {
      int listen_port = env_port("ONLYOFFICE_LISTEN_PORT", 18000);
      remember(fd, local ? local : listen_port, 0);
      if (addr && addrlen) fill_inet(addr, addrlen, 0);
    }
  }
  return fd;
}

__attribute__((constructor))
static void on_load(void) {
  init_reals();
  preload_log("ds-preload loaded");
}
