pipeline {
    agent any

    options {
        skipDefaultCheckout(true)
        disableConcurrentBuilds()
    }

    parameters {
        string(name: 'HOST_PORT', defaultValue: '8971', description: 'Primary loopback port exposed to Nginx')
        string(name: 'ALT_PORT', defaultValue: '8981', description: 'Alternate loopback port used while switching')
        string(name: 'DOCKER_NETWORK', defaultValue: 'shu-timetable-master', description: 'Existing Docker network shared with the frontend')
    }

    environment {
        IMAGE_NAME = 'shu-timetable-master-backend'
        CONTAINER_NAME = 'shu-timetable-master-backend'
        APP_ENV_CREDENTIALS_ID = 'shu-timetable-master-backend-env'
        DEPLOY_BRANCH = 'main'
        HOST_PORT = "${params.HOST_PORT ?: '8971'}"
        ALT_PORT = "${params.ALT_PORT ?: '8981'}"
        DOCKER_NETWORK = "${params.DOCKER_NETWORK ?: 'shu-timetable-master'}"
    }

    stages {
        stage('Checkout') {
            steps {
                deleteDir()
                script {
                    def scmVars = checkout scm

                    env.GIT_COMMIT = scmVars.GIT_COMMIT ?: sh(
                        script: 'git rev-parse HEAD',
                        returnStdout: true
                    ).trim()

                    def branch = (
                        env.BRANCH_NAME
                            ?: scmVars.GIT_BRANCH
                            ?: env.GIT_BRANCH
                            ?: ''
                    ).replaceFirst(/^origin\//, '')

                    env.CURRENT_BRANCH = branch
                    env.DEPLOY_TARGET = branch == env.DEPLOY_BRANCH ? 'true' : 'false'
                    env.DOCKER_BUILD_TAG = (
                        env.BUILD_TAG ?: "build-${env.BUILD_NUMBER}"
                    ).replaceAll(/[^A-Za-z0-9_.-]/, '-')
                }
            }
        }

        stage('Install') {
            steps {
                sh '''
                    set -eu
                    corepack yarn install --immutable
                    corepack yarn playwright:install
                '''
            }
        }

        stage('Generate catalog') {
            steps {
                withCredentials([file(credentialsId: env.APP_ENV_CREDENTIALS_ID, variable: 'APP_ENV_FILE')]) {
                    sh '''
                        set -eu
                        trap 'rm -f .env' EXIT HUP INT TERM
                        cp "${APP_ENV_FILE}" .env
                        corepack yarn catalog:generate
                        test -s generated/catalog.json
                    '''
                }
            }
        }

        stage('Verify') {
            steps {
                sh '''
                    set -eu
                    corepack yarn lint
                    corepack yarn format:check
                    corepack yarn typecheck
                    corepack yarn test
                '''
            }
        }

        stage('Build image') {
            steps {
                sh '''
                    set -eu
                    docker build --pull --tag "${IMAGE_NAME}:${GIT_COMMIT}" .
                '''
            }
        }

        stage('Smoke test') {
            when {
                environment name: 'DEPLOY_TARGET', value: 'false'
            }
            steps {
                withCredentials([file(credentialsId: env.APP_ENV_CREDENTIALS_ID, variable: 'APP_ENV_FILE')]) {
                    sh '''
                        set -eu
                        RELEASE_IMAGE="${IMAGE_NAME}:${GIT_COMMIT}" \
                        CANDIDATE_NAME="${CONTAINER_NAME}-candidate-${DOCKER_BUILD_TAG}" \
                        ./scripts/deploy-container.sh smoke
                    '''
                }
            }
        }

        stage('Deploy') {
            when {
                environment name: 'DEPLOY_TARGET', value: 'true'
            }
            steps {
                script {
                    lock(resource: 'shu-timetable-master-backend-production', inversePrecedence: true) {
                        withCredentials([file(credentialsId: env.APP_ENV_CREDENTIALS_ID, variable: 'APP_ENV_FILE')]) {
                            sh '''
                                set -eu
                                RELEASE_IMAGE="${IMAGE_NAME}:${GIT_COMMIT}" \
                                CANDIDATE_NAME="${CONTAINER_NAME}-candidate-${DOCKER_BUILD_TAG}" \
                                DOCKER_NETWORK="${DOCKER_NETWORK}" \
                                ./scripts/deploy-container.sh smoke

                                RELEASE_IMAGE="${IMAGE_NAME}:${GIT_COMMIT}" \
                                HOST_PORT="${HOST_PORT}" \
                                ALT_PORT="${ALT_PORT}" \
                                CONTAINER_NAME="${CONTAINER_NAME}" \
                                NGINX_SERVICE="${CONTAINER_NAME}" \
                                DOCKER_NETWORK="${DOCKER_NETWORK}" \
                                ./scripts/deploy-container.sh deploy
                            '''
                        }
                    }
                }
            }
        }
    }

    post {
        always {
            sh 'docker rm -f "${CONTAINER_NAME}-candidate-${DOCKER_BUILD_TAG}" >/dev/null 2>&1 || true'
            script {
                def icon = [
                    SUCCESS: '✅',
                    FAILURE: '❌',
                    ABORTED: '⚠️',
                    UNSTABLE: '⚠️'
                ].get(currentBuild.currentResult, 'ℹ️')

                def message = """${icon} ${env.JOB_NAME} #${env.BUILD_NUMBER}: ${currentBuild.currentResult}
Branch: ${env.CURRENT_BRANCH ?: 'unknown'}
Commit: ${(env.GIT_COMMIT ?: 'unknown').take(7)}
Build: ${env.BUILD_URL}"""

                try {
                    withCredentials([
                        string(credentialsId: 'Telegram-Token', variable: 'TELEGRAM_TOKEN'),
                        string(credentialsId: 'Telegram-ID', variable: 'TELEGRAM_ID')
                    ]) {
                        withEnv(["TELEGRAM_MESSAGE=${message}"]) {
                            def notified = sh(
                                returnStatus: true,
                                script: '''
                                    set +x
                                    # 토큰이 든 주소는 셸 내장 printf로 curl 설정 파일 형식으로 만들어 stdin으로 넘긴다.
                                    # 명령 인자에 넣으면 실행 중에 /proc/<pid>/cmdline에서 보인다.
                                    printf 'url = "https://api.telegram.org/bot%s/sendMessage"\\n' "${TELEGRAM_TOKEN}" \
                                        | curl --silent --show-error --fail --max-time 10 --output /dev/null \
                                            --config - \
                                            --data-urlencode "chat_id=${TELEGRAM_ID}" \
                                            --data-urlencode "text=${TELEGRAM_MESSAGE}"
                                '''
                            )

                            if (notified != 0) {
                                echo 'Telegram notification failed'
                            }
                        }
                    }
                } catch (Exception error) {
                    echo "Telegram notification unavailable: ${error.class.simpleName}"
                }
            }
        }
    }
}
