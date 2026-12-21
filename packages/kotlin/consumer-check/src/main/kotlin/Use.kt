import dev.versimo.bucketFor
import dev.versimo.compareSemver

fun main() {
    println(bucketFor("billing", "user-42"))
    println(compareSemver("1.0.0", "1.1.0"))
}
