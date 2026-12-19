# Build the all-in-one image by chaining the existing image targets.
#
#   docker buildx bake -f deploy/all-in-one/docker-bake.hcl
#
# The computer/server/worker/migrate targets build from the unmodified
# upstream Dockerfiles; the all-in-one target receives them as named contexts.

variable "TAG" {
  default = "outcomego-all-in-one:local"
}

variable "OUTCOMEGO_VERSION" {
  default = "0.1.9"
}

group "default" {
  targets = ["all-in-one"]
}

target "computer" {
  context    = "."
  dockerfile = "docker/computer.Dockerfile"
  target     = "runtime"
}

target "server" {
  context    = "."
  dockerfile = "docker/app.Dockerfile"
  target     = "server"
}

target "worker" {
  context    = "."
  dockerfile = "docker/app.Dockerfile"
  target     = "worker"
}

target "migrate" {
  context    = "."
  dockerfile = "docker/app.Dockerfile"
  target     = "migrate"
}

target "all-in-one" {
  context    = "."
  dockerfile = "deploy/all-in-one/Dockerfile"
  contexts = {
    computer = "target:computer"
    server   = "target:server"
    worker   = "target:worker"
    migrate  = "target:migrate"
  }
  args = {
    OUTCOMEGO_VERSION = OUTCOMEGO_VERSION
  }
  tags = [TAG]
}
